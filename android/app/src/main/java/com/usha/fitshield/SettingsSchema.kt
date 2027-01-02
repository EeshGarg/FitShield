package com.usha.fitshield

import org.json.JSONArray
import org.json.JSONObject

/**
 * The ONE canonical table of settings keys a backup may write, with the type and
 * range each must have. Backup import (MainActivity.importSettingsFrom) routes
 * every field through [sanitize]; nothing else decides what is importable.
 *
 * The key set mirrors extension/backup.js DURABLE_KEYS (so the same backup file is
 * accepted by both platforms) plus the Android-only keys the WebView UI and the
 * app-blocking policy store. Ranges mirror fitshield-core.js (timer 10..900 s,
 * pass 1..240 min). A key that is not in the table is dropped; a value of the
 * wrong type is rejected for that key alone and the device keeps its current
 * value. Device-local / security keys (consent, unlocks, keep-alive, passes...)
 * are not in the table, so they can never be imported; [SettingsJson.DEVICE_LOCAL_KEYS]
 * is additionally checked by the caller.
 */
internal object SettingsSchema {

    private enum class Kind { BOOL, INT, NUMBER, ENUM, TEXT, TIME, TEXT_LIST, COUNT_MAP, TREE_OBJECT, TREE_LIST, COLORS }

    private class Spec(
        val kind: Kind,
        val min: Double = 0.0,
        val max: Double = 0.0,
        val maxLen: Int = 0,
        val maxItems: Int = 0,
        val values: Set<String> = emptySet(),
        val limits: SettingsRules.TreeLimits = SettingsRules.TreeLimits(MAX_DEPTH, MAX_NODES, MAX_STRING)
    )

    // Hard bounds for generic structured values (stats, schedule, custom recipes...).
    const val MAX_DEPTH = 8
    const val MAX_NODES = 20_000
    const val MAX_STRING = 2_000
    private const val MAX_COUNT = 1.0e12
    private val COLOR_RE = Regex("^#[0-9a-fA-F]{3,8}$")
    private val LANG_RE = Regex("^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8}){0,2}$")
    private val FORBIDDEN = setOf("__proto__", "constructor", "prototype")

    private fun isHostileChar(c: Char): Boolean = SettingsRules.isHostileChar(c)

    private fun isClean(s: String): Boolean = SettingsRules.isClean(s)

    private fun bool() = Spec(Kind.BOOL)
    private fun int(min: Int, max: Int) = Spec(Kind.INT, min.toDouble(), max.toDouble())
    private fun number(min: Double, max: Double) = Spec(Kind.NUMBER, min, max)
    private fun enumOf(vararg v: String) = Spec(Kind.ENUM, values = v.toSet())
    private fun text(maxLen: Int) = Spec(Kind.TEXT, maxLen = maxLen)
    private fun list(maxItems: Int, maxLen: Int) = Spec(Kind.TEXT_LIST, maxItems = maxItems, maxLen = maxLen)
    private fun counts() = Spec(Kind.COUNT_MAP, maxItems = 5_000, maxLen = 200)

    /** key -> required type/range. The single source of truth. */
    private val TABLE: Map<String, Spec> = mapOf(
        // schema
        "schemaVersion" to int(0, 2),
        // blocking (extension)
        "enabled" to bool(),
        "timerSeconds" to int(10, 900),
        "passDurationMinutes" to int(1, 240),
        "passDailyLimit" to int(0, 20),
        "passCooldownMinutes" to int(0, 240),
        "frictionProfile" to enumOf("light", "standard", "strict", "custom"),
        "askIntent" to bool(),
        "repeatFrictionEnabled" to bool(),
        "repeatExtraSeconds" to int(0, 3_600),
        "schedule" to Spec(Kind.TREE_OBJECT),
        "scheduleEnabled" to bool(),
        "scheduleStart" to Spec(Kind.TIME),
        "scheduleEnd" to Spec(Kind.TIME),
        "deliverySitesEnabled" to bool(),
        "fastFoodSitesEnabled" to bool(),
        "customSitesEnabled" to bool(),
        "disabledDeliverySiteKeys" to list(5_000, 200),
        "disabledFastFoodSiteKeys" to list(5_000, 200),
        "customSites" to Spec(Kind.TREE_LIST, maxItems = CrossPlatformImport.MAX_CUSTOM_SITES),
        "enabledCountries" to list(300, 64),
        "enabledCategories" to list(100, 64),
        "quickAccessCountries" to list(300, 64),
        "quickAccessCategories" to list(100, 64),
        // kitchen + alternatives
        "dietPreference" to enumOf("omnivore", "vegetarian", "vegan", "pescatarian"),
        "pantry" to list(500, 64),
        "equipment" to list(100, 64),
        "avoidAllergens" to list(50, 64),
        "alternativeFavorites" to list(2_000, 200),
        "customAlternatives" to Spec(Kind.TREE_LIST, maxItems = CrossPlatformImport.MAX_CUSTOM_ALTERNATIVES),
        // statistics
        "stats" to Spec(Kind.TREE_OBJECT),
        "blockedByDomain" to counts(),
        "blockedByCategory" to counts(),
        "blockedByCountry" to counts(),
        "blockedByApp" to counts(),
        "showEstimates" to bool(),
        "recapEnabled" to bool(),
        "blockedVisits" to int(0, 1_000_000_000),
        "recipesChosen" to int(0, 1_000_000_000),
        "caloriesAvoided" to number(0.0, MAX_COUNT),
        "legacy" to Spec(Kind.TREE_OBJECT, limits = SettingsRules.LEGACY_LIMITS),
        // presentation + preferences
        "theme" to text(40),
        "themeMode" to enumOf("system", "light", "dark"),
        "themeColors" to Spec(Kind.COLORS),
        "cardOrder" to list(50, 40),
        "uiLanguage" to text(24),
        "currency" to text(8),
        "avgMealCost" to number(0.0, 10_000_000.0),
        "avgMealCalories" to number(0.0, 100_000.0),
        "mealStatsCustomized" to bool(),
        // Android app blocking
        "appBlockingEnabled" to bool(),
        "appBlockDelivery" to bool(),
        "appBlockFastFood" to bool(),
        "appBlockRestaurant" to bool(),
        "appBlockGrocery" to bool(),
        "appBlockCoffee" to bool(),
        "appBlockDessert" to bool(),
        "appBlockMealKit" to bool(),
        "appUnlockMinutes" to int(1, 240),
        "appAllowBrands" to list(2_000, 100),
        "androidWelcomed" to bool()
    )

    /** True when [key] is a known, importable setting. */
    fun isKnown(key: String): Boolean =
        key in TABLE && key != WebAppBridge.ACCESSIBILITY_CONSENT_KEY && key !in SettingsJson.DEVICE_LOCAL_KEYS

    /**
     * The validated value to store for [key], or null when the key is unknown or
     * [value] has the wrong type. Numbers are clamped, strings length-bounded,
     * lists size-bounded with invalid elements dropped. Never throws.
     * Result types: Boolean, Long, Double, String, JSONArray, JSONObject.
     */
    fun sanitize(key: String, value: Any?): Any? {
        if (!isKnown(key)) return null
        val spec = TABLE[key] ?: return null
        return runCatching { check(spec, value) }.getOrNull()
    }

    /**
     * True when [checked], what [sanitize] made of a list or count map, lost entries of
     * [value] (past the cap or unusable), so the import can name [key] as not carried.
     */
    fun dropsEntries(key: String, value: Any?, checked: Any?): Boolean = when (TABLE[key]?.kind) {
        Kind.TEXT_LIST -> value is JSONArray && checked is JSONArray && SettingsRules.dropsEntries(
            (0 until value.length()).map { value.opt(it).takeUnless { v -> v == JSONObject.NULL } },
            (0 until checked.length()).mapTo(HashSet()) { checked.getString(it) }
        )
        Kind.COUNT_MAP -> value is JSONObject && checked is JSONObject && checked.length() < value.length()
        else -> false
    }

    private fun finite(v: Any?): Double? = SettingsRules.finite(v)

    private fun check(spec: Spec, v: Any?): Any? {
        if (v == null || v == JSONObject.NULL) return null
        return when (spec.kind) {
            Kind.BOOL -> v as? Boolean
            Kind.INT -> SettingsRules.clampInt(v, spec.min, spec.max)
            Kind.NUMBER -> SettingsRules.clampNumber(v, spec.min, spec.max)
            Kind.ENUM -> (v as? String)?.takeIf { it in spec.values }
            Kind.TEXT -> (v as? String)?.takeIf { it.length <= spec.maxLen && isClean(it) }
            Kind.TIME -> (v as? String)?.takeIf { SettingsRules.isTime(it) }
            Kind.TEXT_LIST -> {
                val arr = v as? JSONArray ?: return null
                val out = JSONArray()
                for (i in 0 until minOf(arr.length(), spec.maxItems)) {
                    val s = arr.opt(i) as? String ?: continue
                    if (s.isEmpty() || s.length > spec.maxLen || !isClean(s)) continue
                    out.put(s)
                }
                out
            }
            Kind.COUNT_MAP -> {
                val obj = v as? JSONObject ?: return null
                val out = JSONObject()
                val keys = obj.keys()
                var n = 0
                while (keys.hasNext() && n < spec.maxItems) {
                    val k = keys.next()
                    if (k.isEmpty() || k.length > spec.maxLen || k in FORBIDDEN || !isClean(k)) continue
                    val c = finite(obj.opt(k)) ?: continue
                    out.put(k, Math.round(c.coerceIn(0.0, MAX_COUNT)))
                    n++
                }
                out
            }
            Kind.TREE_OBJECT -> (v as? JSONObject)?.let { tree(it, 0, intArrayOf(0), spec.limits) as? JSONObject }
            Kind.TREE_LIST -> {
                val arr = v as? JSONArray ?: return null
                // Over-long lists are truncated (the engine itself slices to its cap), not rejected.
                val capped = JSONArray()
                for (i in 0 until minOf(arr.length(), spec.maxItems)) capped.put(arr.opt(i))
                tree(capped, 0, intArrayOf(0), spec.limits) as? JSONArray
            }
            Kind.COLORS -> {
                val obj = v as? JSONObject ?: return null
                val out = JSONObject()
                for (k in listOf("bg", "panel", "text", "accent")) {
                    val s = obj.opt(k) as? String ?: continue
                    if (COLOR_RE.matches(s)) out.put(k, s)
                }
                finite(obj.opt("radius"))?.let { out.put("radius", Math.round(it.coerceIn(0.0, 48.0))) }
                if (out.length() == 0) null else out
            }
        }
    }

    /**
     * Copy a generic JSON value with prototype-polluting keys removed. Returns
     * null when it is deeper than [limits] allow, has more nodes than they allow,
     * contains a non-finite number or a longer string: the whole field
     * is then rejected rather than half-kept.
     */
    private fun tree(v: Any?, depth: Int, budget: IntArray, limits: SettingsRules.TreeLimits): Any? {
        if (depth > limits.depth || ++budget[0] > limits.nodes) return null
        return when (v) {
            null, JSONObject.NULL -> JSONObject.NULL
            is Boolean -> v
            is Number -> if (v.toDouble().isFinite()) v else null
            is String -> if (v.length <= limits.string) v.filter { !isHostileChar(it) } else null
            is JSONArray -> {
                val out = JSONArray()
                for (i in 0 until v.length()) out.put(tree(v.opt(i), depth + 1, budget, limits) ?: return null)
                out
            }
            is JSONObject -> {
                val out = JSONObject()
                val names = v.keys()
                while (names.hasNext()) {
                    val k = names.next()
                    if (k in FORBIDDEN) continue
                    if (k.length > 200) return null
                    if (!isClean(k)) continue
                    out.put(k, tree(v.opt(k), depth + 1, budget, limits) ?: return null)
                }
                out
            }
            else -> null
        }
    }
}
