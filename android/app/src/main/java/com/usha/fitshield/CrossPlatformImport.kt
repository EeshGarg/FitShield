package com.usha.fitshield

/**
 * Pure mapping between the extension's backup shapes and Android's, so a backup made
 * on one platform imports honestly on the other. No Android and no org.json in here:
 * the caller (MainActivity.importSettingsFrom) turns JSON into these plain types, and
 * LogicTests runs this on a plain JVM.
 *
 * The rule for anything that does not map exactly is to fail toward MORE blocking and
 * to say so ([Flat.carried] false), never to turn into a different window or colour set
 * that is then counted as imported.
 */
object CrossPlatformImport {

    /** One extension schedule window. [days] null means the window did not say (= every day). */
    class Window(val days: List<Int>?, val start: String?, val end: String?)

    /**
     * The flat trio Android's AppBlockPolicy reads. [start]/[end] are null when the
     * existing device values must be left alone. [carried] is false when the structured
     * schedule could not be represented, in which case [enabled] is false (schedule off =
     * blocked all day), which can never block less than any window could.
     */
    class Flat(val enabled: Boolean, val start: String?, val end: String?, val carried: Boolean) {
        override fun equals(other: Any?) = other is Flat && enabled == other.enabled &&
            start == other.start && end == other.end && carried == other.carried
        override fun hashCode() = ((enabled.hashCode() * 31 + (start?.hashCode() ?: 0)) * 31 + (end?.hashCode() ?: 0)) * 31 + carried.hashCode()
        override fun toString() = "Flat($enabled,$start,$end,carried=$carried)"
    }

    private fun clock(text: String?): String? {
        val minutes = Schedule.parseMinutes(text ?: return null) ?: return null
        return "%02d:%02d".format(minutes / 60, minutes % 60)
    }

    /** core's normalizeDays: distinct 0..6, sorted; nothing usable means every day. */
    private fun days(raw: List<Int>?): List<Int> {
        val d = raw?.filter { it in 0..6 }?.distinct()?.sorted() ?: emptyList()
        return if (d.isEmpty()) (0..6).toList() else d
    }

    /**
     * core normalizeSchedule + scheduleToLegacy, mirrored. A window whose times do not
     * parse is dropped (as core does); mode "windows" with none left is "always".
     */
    fun scheduleToFlat(mode: String?, windows: List<Window?>): Flat {
        data class W(val days: List<Int>, val start: String, val end: String)
        val valid = windows.filterNotNull().mapNotNull { w ->
            val s = clock(w.start)
            val e = clock(w.end)
            if (s == null || e == null) null else W(days(w.days), s, e)
        }
        val single = valid.singleOrNull()?.takeIf { it.days.size == 7 }
        if (mode != "windows" || valid.isEmpty()) {
            // Always blocking: exact. Keep the hours of a lone daily window so the toggle restores them.
            return Flat(false, single?.start, single?.end, true)
        }
        if (single != null) return Flat(true, single.start, single.end, true)
        return Flat(false, null, null, false)
    }

    /**
     * Extension `theme` colours -> Android `themeColors` fields (bg, panel, text, accent,
     * radius). Only hex colours map (Android rejects rgb()/hsl()), and the Android theme
     * UI ignores a colour set without a background, so null (not carried) when [bg] is not
     * hex. [radius] is clamped to Android's 0..48.
     */
    fun themeColors(bg: String?, panel: String?, text: String?, accent: String?, radius: Double?): Map<String, Any>? {
        val hex = Regex("^#[0-9a-fA-F]{3,8}$")
        if (bg == null || !hex.matches(bg)) return null
        val out = LinkedHashMap<String, Any>()
        out["bg"] = bg
        panel?.takeIf { hex.matches(it) }?.let { out["panel"] = it }
        text?.takeIf { hex.matches(it) }?.let { out["text"] = it }
        accent?.takeIf { hex.matches(it) }?.let { out["accent"] = it }
        radius?.takeIf { it.isFinite() }?.let { out["radius"] = Math.round(it.coerceIn(0.0, 48.0)) }
        return out
    }
}
