package com.usha.fitshield

import androidx.core.graphics.ColorUtils
import org.json.JSONObject

/**
 * The background the page is drawing, worked out from the stored theme the same
 * way assets/web/theme.js does (resolveColors + sanitizeColors), so the system
 * bars match the page. The presets are held to theme.js by a Node test.
 */
object ThemeBars {

    private class Preset(val bg: String, val panel: String, val text: String, val accent: String) {
        fun color(key: String) = when (key) {
            "bg" -> bg
            "panel" -> panel
            "text" -> text
            else -> accent
        }
    }

    private val DARK = Preset("#0d1117", "#161c25", "#f3f8fb", "#7ef0a8")
    private val LIGHT = Preset("#f2f2ee", "#fffdf7", "#161616", "#22b14c")
    private val RETIRED_LIGHT = listOf(
        Preset("#f5f7fa", "#ffffff", "#0d1117", "#7ef0a8"),
        Preset("#f4f6fa", "#ffffff", "#1b2430", "#15a05a")
    )
    private val UNTOUCHED = listOf(DARK, LIGHT) + RETIRED_LIGHT +
        Preset("#0f141b", "#1a212b", "#edf2f7", "#7ef0a8")
    private val KEYS = listOf("bg", "panel", "text", "accent")
    private val HEX = Regex("^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")

    /**
     * Opaque ARGB of the page background. [themeMode] and [themeColors] are the raw
     * stored strings (JSON as android-shim.js writes it); either may be missing or
     * malformed. [phoneNight] is the phone's dark setting.
     */
    fun background(themeMode: String?, themeColors: String?, phoneNight: Boolean): Int {
        val mode = themeMode?.trim()?.trim('"')
        val phone = if (phoneNight) DARK else LIGHT
        val base = when (mode) {
            "light" -> LIGHT
            "dark" -> DARK
            else -> phone
        }
        val stored = themeColors?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (stored == null || !stored.has("bg")) return argb(base.bg)
        fun matches(presets: List<Preset>) = presets.any { p ->
            KEYS.all { stored.isNull(it) || stored.optString(it).lowercase() == p.color(it) }
        }
        val retired = mode != "dark" && !stored.isNull("bg") && matches(RETIRED_LIGHT)
        val system = mode != "light" && mode != "dark"
        if (retired || (system && matches(UNTOUCHED))) return argb(base.bg)
        val bg = stored.opt("bg") as? String
        return argb(if (bg != null && HEX.matches(bg)) bg else phone.bg)
    }

    /** True when black icons show better than white ones on [background]. */
    fun needsDarkIcons(background: Int): Boolean =
        ColorUtils.calculateContrast(BLACK, background) >= ColorUtils.calculateContrast(WHITE, background)

    private const val BLACK = 0xFF000000.toInt()
    private const val WHITE = 0xFFFFFFFF.toInt()

    /** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`; alpha is ignored, as in theme.js. */
    private fun argb(hex: String): Int {
        var h = hex.removePrefix("#")
        if (h.length <= 4) h = h.map { "$it$it" }.joinToString("")
        return BLACK or h.take(6).toInt(16)
    }
}
