package com.usha.fitshield

import android.content.SharedPreferences
import org.json.JSONObject

/**
 * Single in-process owner of the interruption counters (`blockedVisits`,
 * `blockedByApp`) and of the ordering between those increments and every other
 * write to the "fitshield" preferences (bridge writes, resets, imports).
 *
 * Why a lock rather than relying on SharedPreferences: an increment is
 * read-modify-write. SharedPreferences makes each edit atomic but not the
 * sequence, so two BlockActivity instances (or an increment racing a
 * WebView storageSet / storageClear / import) could read the same value and
 * lose one update, or a reset could be overwritten by an increment computed
 * from the pre-reset value. All writers run in one process, so [LOCK] makes the
 * read-modify-write indivisible and gives a total order with resets.
 *
 * Reset wins: any write that replaces or erases data calls [withWrite] with
 * `resets = true`, which bumps [generation]. An increment carries the generation
 * it was observed under; if a reset happened since, the increment is dropped
 * rather than re-creating a counter the user just cleared.
 *
 * Writes use apply(): the in-memory map updates synchronously under the lock
 * (so the next reader sees it), and apply's disk writes are queued in order.
 * A counter that misses disk on a full disk is a lost tick, not corruption.
 * Page writes: no JavaScript path increments a counter (the page only reads them
 * and removes them on reset), so the bridges REFUSE a page `storageSet` /
 * `storageSetChecked` of any [isCounterKey] key (reason protected_key). A page
 * read-modify-write would otherwise blindly overwrite native increments made since
 * it read the value. Removal and clear (resets) stay allowed and bump [generation].
 * Import is native and goes through [withWrite] directly. A future page-side counter
 * must be added here as an atomic native increment, not as a storageSet.
 * Stored format is unchanged: blockedVisits is a numeric string, blockedByApp a
 * JSON object of label -> count (SettingsSchema COUNT_MAP).
 */
internal object StatsStore {
    val LOCK = Any()

    @Volatile var generation: Long = 0L
        private set

    /** Run a non-stats-aware write (bridge set/remove/clear/import) in order with increments. */
    fun <T> withWrite(resets: Boolean, block: () -> T): T = synchronized(LOCK) {
        if (resets) generation++
        block()
    }

    /** True when [key] is one of the counters an increment touches. */
    fun isCounterKey(key: String) = key == "blockedVisits" || key == "blockedByApp" || key == "stats" ||
        key == "blockedByDomain" || key == "blockedByCategory" || key == "blockedByCountry"

    /**
     * Count one interruption for [label]. Returns false when dropped because a
     * reset happened after [observedGeneration] was read.
     */
    fun recordInterruption(prefs: SharedPreferences, label: String, observedGeneration: Long = generation): Boolean =
        synchronized(LOCK) {
            if (observedGeneration != generation) return false
            val visits = CountRules.nextCount(prefs.getString("blockedVisits", "0"))
            val byApp = try { JSONObject(prefs.getString("blockedByApp", "{}") ?: "{}") } catch (e: Exception) { JSONObject() }
            byApp.put(label, CountRules.nextCount(byApp.opt(label)))
            prefs.edit()
                .putString("blockedVisits", visits.toString())
                .putString("blockedByApp", byApp.toString())
                .apply()
            true
        }

    /**
     * Add one to [field] in today's row of `stats.history` (device-local day),
     * preserving every other key under `stats`. Read-modify-write under [LOCK];
     * dropped when a reset happened after [observedGeneration]. Corrupt stored
     * history is sanitized, never allowed to wipe the rest of the object.
     */
    fun recordHistory(
        prefs: SharedPreferences,
        field: String,
        observedGeneration: Long = generation,
        zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
        nowMs: Long = System.currentTimeMillis()
    ): Boolean = recordHistory(prefs, listOf(field), observedGeneration, zone, nowMs)

    /** Largest unparseable `stats` string kept as `stats.corrupt`; bigger is not overwritten at all. */
    const val MAX_CORRUPT_BACKUP_CHARS = 262_144

    /**
     * Add one to each of [fields] in today's row in a single locked write, so a
     * reset can never land between them. If the stored `stats` value cannot be
     * parsed, its exact bytes are kept under `stats.corrupt` (newest only) before
     * the fresh object replaces it; a value too large to keep is left untouched
     * and the tick is dropped (refusing to write is safer than discarding data).
     */
    fun recordHistory(
        prefs: SharedPreferences,
        fields: List<String>,
        observedGeneration: Long = generation,
        zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
        nowMs: Long = System.currentTimeMillis()
    ): Boolean = synchronized(LOCK) {
        if (observedGeneration != generation) return false
        val stored = prefs.getString("stats", null)
        var preserve: String? = null
        val stats = if (stored.isNullOrEmpty()) JSONObject() else try { JSONObject(stored) } catch (e: Exception) {
            if (stored.length > MAX_CORRUPT_BACKUP_CHARS) return false
            preserve = stored
            JSONObject()
        }
        val raw = stats.optJSONArray("history")
        val parsed = ArrayList<Any?>()
        if (raw != null) for (i in 0 until raw.length()) {
            val o = raw.optJSONObject(i) ?: continue
            val m = HashMap<String, Any?>()
            o.keys().forEach { k -> m[k] = o.opt(k) }
            parsed.add(m)
        }
        val today = StatsHistoryRules.dayKey(nowMs, zone)
        val rows = StatsHistoryRules.incrementAll(StatsHistoryRules.sanitize(parsed, today), today, fields)
        val out = org.json.JSONArray()
        rows.forEach { r ->
            val o = JSONObject().put("day", r.day)
            r.counts.forEach { (k, v) -> o.put(k, v) }
            out.put(o)
        }
        stats.put("history", out)
        val edit = prefs.edit()
        if (preserve != null) edit.putString("stats.corrupt", preserve)
        edit.putString("stats", stats.toString()).apply()
        true
    }
}
