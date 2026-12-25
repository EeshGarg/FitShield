package com.usha.fitshield

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/**
 * Pure rules for the per-day `stats.history` rows the Last 7 days recap reads.
 * No Android imports (compiled into :logic). Shape and semantics mirror the
 * extension's `applyStatEvent` / `normalizeStatHistory` in fitshield-core.js:
 * rows are `{ day: "YYYY-MM-DD" (device-local), <events in STAT_EVENTS order> }`,
 * kept sorted by day and capped at [MAX_HISTORY_DAYS].
 *
 * Android records only the four events it can observe (interruptions, left,
 * continued, passesUsed). The alternatives events have no Android action, so
 * those keys are never written: absent means "not recorded", not zero.
 */
internal object StatsHistoryRules {
    /** Same value as MAX_HISTORY_DAYS in extension/fitshield-core.js. */
    const val MAX_HISTORY_DAYS = 70
    const val MAX_STAT_TOTAL = 1_000_000_000L

    /** Extension STAT_EVENTS order. */
    val FIELDS = listOf(
        "interruptions", "left", "continued", "passesUsed",
        "alternativesViewed", "alternativesSelected", "alternativesMade"
    )
    /** The events Android observes; new rows start with these at zero. */
    val RECORDED = listOf("interruptions", "left", "continued", "passesUsed")

    class Row(val day: String, val counts: Map<String, Long>)

    private val DAY = Regex("\\d{4}-\\d{2}-\\d{2}")

    fun dayKey(epochMs: Long, zone: ZoneId): String =
        LocalDate.ofInstant(Instant.ofEpochMilli(epochMs), zone).toString()

    private fun validDay(day: String): Boolean =
        DAY.matches(day) && runCatching { LocalDate.parse(day) }.isSuccess

    private fun count(v: Any?): Long? {
        val d = when (v) {
            is Number -> v.toDouble()
            is String -> v.trim().toDoubleOrNull()
            else -> null
        } ?: return null
        if (d.isNaN() || d.isInfinite() || d < 0.0) return null
        return Math.floor(minOf(d, MAX_STAT_TOTAL.toDouble())).toLong()
    }

    /**
     * Defensive rebuild of stored history. Non-map entries, bad day strings and
     * bad counts are dropped (a bad count drops that field only); duplicate days
     * merge; rows sort by day; the newest [MAX_HISTORY_DAYS] survive.
     */
    fun sanitize(raw: Any?, today: String? = null): List<Row> {
        val list = raw as? List<*> ?: return emptyList()
        // READ paths only (recap, display) pass [today] to exclude rows later than
        // tomorrow. Write paths never do: a backward clock jump makes real rows look
        // future, and a write must not delete history based on the clock.
        val latest = if (today != null && validDay(today)) LocalDate.parse(today).plusDays(1).toString() else null
        val byDay = sortedMapOf<String, MutableMap<String, Long>>()
        for (entry in list) {
            val m = entry as? Map<*, *> ?: continue
            val day = (m["day"] as? String)?.take(10) ?: continue
            if (!validDay(day)) continue
            if (latest != null && day > latest) continue
            val into = byDay.getOrPut(day) { linkedMapOf() }
            for (f in FIELDS) {
                val c = count(m[f]) ?: continue
                into[f] = minOf(MAX_STAT_TOTAL, (into[f] ?: 0L) + c)
            }
        }
        return byDay.entries.map { (day, c) ->
            Row(day, FIELDS.filter { c.containsKey(it) }.associateWith { c.getValue(it) })
        }.takeLast(MAX_HISTORY_DAYS)
    }

    /** Add one to every field in [fields] for [dayKey] as one step (one row, one write). */
    fun incrementAll(history: List<Row>, dayKey: String, fields: List<String>): List<Row> =
        fields.fold(history) { acc, f -> increment(acc, dayKey, f) }

    /** Add one to [field] for [dayKey]. Unknown fields and bad day keys change nothing. */
    fun increment(history: List<Row>, dayKey: String, field: String): List<Row> {
        val rows = sanitize(history.map { r -> HashMap<String, Any?>(r.counts).also { it["day"] = r.day } })
        if (field !in FIELDS || !validDay(dayKey)) return rows
        val at = rows.indexOfFirst { it.day == dayKey }
        if (at >= 0) {
            val row = rows[at]
            val merged = FIELDS.filter { row.counts.containsKey(it) || it == field }.associateWith {
                val base = row.counts[it] ?: 0L
                if (it == field) minOf(MAX_STAT_TOTAL, base + 1) else base
            }
            return rows.toMutableList().also { it[at] = Row(dayKey, merged) }
        }
        // Older than a full window (bad clock / stale event): must not evict a real day.
        if (rows.size >= MAX_HISTORY_DAYS && dayKey < rows.first().day) return rows
        val fresh = FIELDS.filter { it in RECORDED || it == field }.associateWith { if (it == field) 1L else 0L }
        return (rows + Row(dayKey, fresh)).sortedBy { it.day }.takeLast(MAX_HISTORY_DAYS)
    }
}
