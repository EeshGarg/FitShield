package com.usha.fitshield

/**
 * A stored switch value as a Boolean. [raw] is the stored text (JSON-quoted or not) or null
 * when absent. A default-true switch FAILS CLOSED: only a clear "false" turns it off, so
 * null / 1 / yes / garbage never silently stops blocking. A default-false switch is strict:
 * only a clear "true" turns it on.
 */
internal fun boolOf(raw: String?, def: Boolean): Boolean {
    if (raw == null) return def
    val v = raw.trim().trim('"').trim()
    return if (def) !v.equals("false", ignoreCase = true) else v.equals("true", ignoreCase = true)
}

/**
 * The scalar rules [SettingsSchema] applies to an imported value, with no Android
 * or org.json in them so the :logic:logicTest task can execute them. The schema
 * keeps the table of keys and the JSON containers; the decisions on numbers,
 * times and text are here.
 */
internal object SettingsRules {

    private val TIME_RE = Regex("^([01]\\d|2[0-3]):[0-5]\\d$")

    /** The value as a finite double, or null for a non-number, NaN or an infinity. */
    fun finite(v: Any?): Double? = (v as? Number)?.toDouble()?.takeIf { it.isFinite() }

    /** A whole number held to [min]..[max]: clamped, then rounded. Null when not a finite number. */
    fun clampInt(v: Any?, min: Double, max: Double): Long? =
        finite(v)?.coerceIn(min, max)?.let { Math.round(it) }

    /** A number held to [min]..[max]. Null when not a finite number. */
    fun clampNumber(v: Any?, min: Double, max: Double): Double? = finite(v)?.coerceIn(min, max)

    /** "HH:MM" on a 24-hour clock. */
    fun isTime(s: String): Boolean = TIME_RE.matches(s)

    /** Control characters (NUL included) and bidi override/isolate marks, which can disguise displayed text. */
    fun isHostileChar(c: Char): Boolean =
        c.isISOControl() || c in '\u202A'..'\u202E' || c in '\u2066'..'\u2069' || c == '\u200E' || c == '\u200F' || c == '\uFEFF'

    fun isClean(s: String): Boolean = s.none { isHostileChar(it) }

    /** Bounds for one structured value: nesting, total values and the longest string. */
    class TreeLimits(val depth: Int, val nodes: Int, val string: Int)

    /**
     * `legacy` holds the lists an import set aside, which may be as long as the file: a tighter
     * bound would reject a real export whole. The import byte cap already bounds memory (a JSON
     * value takes at least two bytes, so no accepted file reaches this many).
     */
    val LEGACY_LIMITS = TreeLimits(16, BackupSizes.MAX_IMPORT_BYTES, BackupSizes.MAX_IMPORT_BYTES)

    /**
     * True when an imported list holds something [kept] does not. [raw] has null for a JSON
     * null; neither that nor an empty string is anybody's data, and a repeat of a kept entry
     * loses nothing.
     */
    fun dropsEntries(raw: List<Any?>, kept: Set<String>): Boolean =
        raw.any { it != null && !(it is String && (it.isEmpty() || it in kept)) }

    /** The lists joined, earlier entries first, each distinct [identity] once. */
    fun <T> union(lists: List<List<T>>, identity: (T) -> String): List<T> {
        val out = LinkedHashMap<String, T>()
        lists.forEach { list -> list.forEach { out[identity(it)] = it } }
        return out.values.toList()
    }
}
