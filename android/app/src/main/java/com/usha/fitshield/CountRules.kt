package com.usha.fitshield

/**
 * The interruption-counter arithmetic, with no Android in it (see [StatsStore]).
 *
 * Stored counts may be anything up to SettingsSchema.MAX_COUNT (1e12), far above
 * Int.MAX, so they are read and added in Long. org.json's optInt and
 * String.toIntOrNull would wrap or drop such a value and corrupt the counter.
 */
object CountRules {

    /** Same ceiling SettingsSchema.MAX_COUNT accepts on import. */
    const val MAX_COUNT: Long = 1_000_000_000_000L

    /**
     * [prev] (a JSON number, or its text) plus one. Anything unusable (null, NaN,
     * infinite, negative, non-numeric) reads as 0; the result never exceeds [MAX_COUNT].
     */
    fun nextCount(prev: Any?): Long {
        val d = when (prev) {
            is Number -> prev.toDouble()
            is String -> prev.trim().trim('"').toDoubleOrNull() ?: 0.0
            else -> 0.0
        }
        val base = if (d.isFinite() && d > 0.0) d.coerceAtMost(MAX_COUNT.toDouble()).toLong() else 0L
        return (base + 1L).coerceAtMost(MAX_COUNT)
    }
}
