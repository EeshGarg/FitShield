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

    /** Largest single step [increment] accepts. */
    const val MAX_STEP = 1_000

    /** Scalar counters the page may bump (each must be an INT in [SettingsSchema]). */
    private val SCALAR_COUNTERS = setOf("blockedVisits", "recipesChosen")

    /**
     * Outcome of [increment]: [count] is the new stored value when [reason] is null,
     * otherwise [reason] is one of invalid_key, invalid_field, invalid_amount,
     * limit_reached, save_failed.
     */
    class Result(val count: Long?, val reason: String?) { val ok get() = reason == null }

    /**
     * Atomically add [by] (1..[MAX_STEP]) to the counter [key]. Scalar counters
     * (blockedVisits, recipesChosen) take no [field]; count maps (blockedByApp,
     * blockedByDomain, blockedByCategory, blockedByCountry) require one. Everything
     * is validated against [SettingsSchema], the whole read-modify-write runs under
     * [LOCK] (so it is ordered with resets and with [recordInterruption]), and the
     * result is clamped to the schema's maximum rather than overflowing. A new label
     * is refused once the map holds the schema's maximum number of labels.
     */
    fun increment(prefs: SharedPreferences, key: String, field: String?, by: Int): Result {
        if (by < 1 || by > MAX_STEP) return Result(null, "invalid_amount")
        val scalar = key in SCALAR_COUNTERS && SettingsSchema.scalarCounterMax(key) != null
        val map = !scalar && SettingsSchema.isCountMapKey(key)
        if (!scalar && !map) return Result(null, "invalid_key")
        if (scalar && field != null) return Result(null, "invalid_field")
        if (map && (field == null || !SettingsSchema.isValidCountField(field))) return Result(null, "invalid_field")
        return synchronized(LOCK) {
            val editor = prefs.edit()
            val next: Long
            if (scalar) {
                val cur = (runCatching { prefs.getString(key, "0") }.getOrNull()?.trim('"', ' ')?.toLongOrNull() ?: 0L).coerceAtLeast(0L)
                next = minOf(cur + by, SettingsSchema.scalarCounterMax(key)!!)
                editor.putString(key, next.toString())
            } else {
                val obj = try { JSONObject(runCatching { prefs.getString(key, "{}") }.getOrNull() ?: "{}") } catch (e: Exception) { JSONObject() }
                if (!obj.has(field!!) && obj.length() >= SettingsSchema.countMapMaxItems()) return@synchronized Result(null, "limit_reached")
                val cur = obj.optLong(field, 0L).coerceAtLeast(0L)
                next = minOf(cur + by, SettingsSchema.countMapEntryMax())
                obj.put(field, next)
                editor.putString(key, obj.toString())
            }
            if (editor.commit()) Result(next, null) else Result(null, "save_failed")
        }
    }
}
