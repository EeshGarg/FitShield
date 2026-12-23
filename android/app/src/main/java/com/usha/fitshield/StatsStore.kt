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
            val visits = (prefs.getString("blockedVisits", "0")?.trim('"')?.toIntOrNull() ?: 0) + 1
            val byApp = try { JSONObject(prefs.getString("blockedByApp", "{}") ?: "{}") } catch (e: Exception) { JSONObject() }
            byApp.put(label, byApp.optInt(label, 0) + 1)
            prefs.edit()
                .putString("blockedVisits", visits.toString())
                .putString("blockedByApp", byApp.toString())
                .apply()
            true
        }
}
