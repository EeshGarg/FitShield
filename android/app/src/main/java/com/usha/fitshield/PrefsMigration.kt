package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * Versioned, ordered, idempotent migration of the "fitshield" SharedPreferences.
 *
 * The version lives in a SEPARATE small file ([META_PREFS]) so the web layer cannot
 * see or overwrite it through storageKeys/storageGet, and "reset all data" cannot
 * leave a stale value. Absent version means 1: the layout every build up to and
 * including 1.0 (versionCode 10) wrote, and also a fresh install (nothing to migrate).
 *
 * [runOnce] runs from [FitShieldApp.onCreate], i.e. before any activity or service,
 * so no component reads settings before the upgrade. Rules:
 *  - a stored version NEWER than [CURRENT] (downgrade) leaves all data untouched;
 *  - a step's edits are written with commit(); only if that succeeds is the version
 *    bumped, otherwise the whole step is retried at the next process start;
 *  - values are only CONVERTED (wrong representation, e.g. a bare word or a
 *    double-encoded number). A value that cannot be converted, or whose conversion
 *    would change its meaning (clamping, dropping list elements), is left exactly as
 *    stored and only its key name is logged. Nothing is ever deleted;
 *  - device-local keys and the accessibility consent are never touched.
 */
internal object PrefsMigration {

    const val CURRENT = 2
    const val META_PREFS = "fitshield_meta"
    const val VERSION_KEY = "prefsSchemaVersion"
    private const val TAG = "FitShieldMigrate"

    private val LOCK = Any()
    @Volatile private var done = false

    /** Process-wide entry point; cheap after the first call. Never throws. */
    fun runOnce(context: Context) {
        if (done) return
        synchronized(LOCK) {
            if (done) return
            val app = context.applicationContext ?: context
            val ok = runCatching {
                run(app.getSharedPreferences("fitshield", Context.MODE_PRIVATE),
                    app.getSharedPreferences(META_PREFS, Context.MODE_PRIVATE))
            }.onFailure { Log.w(TAG, "migration failed; will retry next start") }.getOrDefault(false)
            done = ok
        }
    }

    /** Test seam: run against explicit stores. Returns true when the stores are (now) at a settled version. */
    fun run(prefs: SharedPreferences, meta: SharedPreferences): Boolean = synchronized(LOCK) {
        val stored = readVersion(meta)
        if (stored > CURRENT) return true            // downgrade: leave newer data alone
        var version = stored
        while (version < CURRENT) {
            val next = version + 1
            val edits = when (next) {
                2 -> normaliseV2(prefs)
                else -> return false
            }
            if (edits.isNotEmpty()) {
                val e = prefs.edit()
                edits.forEach { (k, v) -> e.putString(k, v) }
                if (!e.commit()) return false         // keep the old version: retry next start
            }
            if (!meta.edit().putInt(VERSION_KEY, next).commit()) return false
            version = next
        }
        true
    }

    private fun readVersion(meta: SharedPreferences): Int {
        val v = runCatching { meta.all[VERSION_KEY] }.getOrNull()
        return when (v) {
            is Int -> if (v >= 1) v else 1
            is Long -> if (v >= 1) v.toInt() else 1
            else -> 1
        }
    }

    /** v1 -> v2: key -> replacement stored text, only for values that need converting. */
    private fun normaliseV2(prefs: SharedPreferences): Map<String, String> {
        val edits = LinkedHashMap<String, String>()
        val snapshot = runCatching { prefs.all }.getOrNull() ?: return edits
        for ((key, stored) in snapshot) {
            if (!SettingsSchema.isKnown(key)) continue          // device-local, consent, unknown: untouched
            val raw = stored as? String
            if (raw == null) { Log.w(TAG, "non-text value kept as is: $key"); continue }
            when (val r = convert(key, raw)) {
                null -> Log.w(TAG, "value kept as is (not convertible): $key")
                raw -> {}
                else -> edits[key] = r
            }
        }
        return edits
    }

    /**
     * The stored text to use for [key], equal to [raw] when nothing needs doing, or
     * null when the value cannot be safely converted (caller leaves it untouched).
     */
    internal fun convert(key: String, raw: String): String? {
        val wasJson = SettingsJson.isJsonText(raw)
        var parsed = SettingsJson.parseStored(raw)
        // Collections already stored as valid JSON are left as they are: sanitising would
        // drop elements, which is a read-time concern, not a reason to rewrite user data.
        if (wasJson && (parsed is JSONArray || parsed is JSONObject)) {
            return if (SettingsSchema.sanitize(key, parsed) != null) raw else null
        }
        var checked = SettingsSchema.sanitize(key, parsed)
        if (checked == null && parsed is String) {
            // Double-encoded scalar such as "\"30\"" or "\"true\"".
            val inner = SettingsJson.parseStored(parsed)
            if (inner !is String) {
                parsed = inner
                checked = SettingsSchema.sanitize(key, inner)
            }
        }
        if (checked == null) return null
        // Convert representation only; a clamped number would change the user's value.
        if (parsed is Number && checked is Number && parsed.toDouble() != checked.toDouble()) return null
        // Already valid JSON text of the same value (30, true, "dark"): keep byte-identical.
        if (wasJson) {
            val original = SettingsJson.parseStored(raw)
            val same = if (original is Number && checked is Number) original.toDouble() == checked.toDouble()
                       else original == checked
            if (same) return raw
        }
        return encode(checked)
    }

    private fun encode(v: Any): String = when (v) {
        is String -> JSONObject.quote(v)
        is Double -> if (!v.isInfinite() && v == Math.floor(v)) v.toLong().toString() else v.toString()
        else -> v.toString()
    }
}
