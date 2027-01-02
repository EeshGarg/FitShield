package com.usha.fitshield

import org.json.JSONArray
import org.json.JSONObject

/** Helpers for settings backup export/import (see MainActivity.importSettingsFrom). */
internal object SettingsJson {
    /**
     * Keys that are device-local or native-internal and are never exported or
     * imported: the accessibility consent (must be given on this device), active
     * app unlocks (like the extension's `passes`), the keep-alive service switch,
     * and the extension's own device-local keys.
     */
    val DEVICE_LOCAL_KEYS: Set<String> = setOf(
        WebAppBridge.ACCESSIBILITY_CONSENT_KEY,
        "appUnlocks",
        AppBlockPolicy.KEY_UNLOCK_ANCHORS,
        AppBlockPolicy.KEY_UNLOCK_LEDGER,
        PassLimitChange.KEY_PENDING,
        "keepAliveEnabled",
        "passes", "siteBypasses", "repeatHistory", "recentAlternatives",
        "dismissedAlternatives", "pendingAlternatives", "lastSeenVersion", "recapDismissedFor"
    )

    private val NUMBER = Regex("^-?\\d+(\\.\\d+)?([eE][+-]?\\d+)?$")

    /**
     * True when [raw] is a complete JSON value (as JSON.stringify would write it).
     * org.json is lenient (it accepts bare words), so shape is checked explicitly:
     * a bare word such as dark is NOT JSON text.
     */
    fun isJsonText(raw: String): Boolean {
        val t = raw.trim()
        if (t.isEmpty()) return false
        if (t == "true" || t == "false" || t == "null" || NUMBER.matches(t)) return true
        val shaped = (t.length >= 2) && (
            (t.first() == '"' && t.last() == '"') ||
            (t.first() == '{' && t.last() == '}') ||
            (t.first() == '[' && t.last() == ']'))
        if (!shaped) return false
        return runCatching { JSONArray("[$t]").length() == 1 }.getOrDefault(false)
    }

    /**
     * The `legacy` text an import should write, or null to leave the stored one
     * alone. Mirrors mergeLegacy in extension/blocklist-records.js: stored keys
     * the file does not set survive and the parked lists (customSites,
     * customAlternatives) are combined, stored entries first. A stored value that cannot be read or is not an
     * object is left as it is, and so is the stored one when the file's is not.
     */
    fun mergeLegacy(stored: Result<String?>, incoming: String): String? {
        if (stored.isFailure) return null
        val added = runCatching { JSONObject(incoming) }.getOrNull() ?: return null
        val text = stored.getOrNull()
        if (text == null || text.trim() == "null") return incoming
        val merged = runCatching { JSONObject(text) }.getOrNull() ?: return null
        val sites = union(listOf(merged.opt("customSites"), added.opt("customSites")))
        val alternatives = union(listOf(merged.opt("customAlternatives"), added.opt("customAlternatives")))
        added.keys().forEach { merged.put(it, added.get(it)) }
        if (sites.isNotEmpty()) merged.put("customSites", JSONArray(sites))
        if (alternatives.isNotEmpty()) merged.put("customAlternatives", JSONArray(alternatives))
        return merged.toString()
    }

    /** The entries of two parked lists (a lone value counts as a list of one), repeats once. */
    private fun union(lists: List<Any?>): List<Any> = SettingsRules.union(lists.map { list ->
        when (list) {
            null, JSONObject.NULL -> emptyList<Any>()
            is JSONArray -> (0 until list.length()).map { list.get(it) }
            else -> listOf(list)
        }
    }) { canonical(it) }

    /** JSON text with object keys sorted, so the same entry written in another key order matches. */
    private fun canonical(v: Any?): String = when (v) {
        is JSONObject -> v.keys().asSequence().toList().sorted()
            .joinToString(",", "{", "}") { JSONObject.quote(it) + ":" + canonical(v.opt(it)) }
        is JSONArray -> (0 until v.length()).joinToString(",", "[", "]") { canonical(v.opt(it)) }
        else -> JSONArray().put(v).toString()
    }

    private fun isBlank(v: Any?): Boolean = v == null || v == JSONObject.NULL || (v is String && v.isBlank())

    /**
     * A file's customSites or customAlternatives in the order the cap should take them
     * (CrossPlatformImport.capOrder). A list within the cap is returned unchanged.
     */
    fun acceptedFirst(key: String, raw: JSONArray): JSONArray {
        val sites = key == "customSites"
        val max = if (sites) CrossPlatformImport.MAX_CUSTOM_SITES else CrossPlatformImport.MAX_CUSTOM_ALTERNATIVES
        if (raw.length() <= max) return raw
        val entries = (0 until raw.length()).map { raw.opt(it) }
        val keys = entries.mapIndexed { i, e ->
            if (sites) CrossPlatformImport.domainKey((if (e is JSONObject) e.opt("domain") else e) as? String)
            // Repeated alternatives are each shown, so every usable one has its own key.
            else i.toString().takeIf { e is JSONObject && isUsableAlternative(e) }
        }
        val out = JSONArray()
        CrossPlatformImport.capOrder(keys, entries.map { isBlank(it) }, max).forEach { out.put(entries[it]) }
        return out
    }

    /** fitshield-core sanitizeCustomAlternative accepts it: it has a name and at least one step. */
    private fun isUsableAlternative(e: JSONObject): Boolean {
        fun text(v: Any?) = !isBlank(v) && v.toString().any { !it.isWhitespace() && !it.isISOControl() }
        val steps = e.optJSONArray("steps") ?: return false
        return (text(e.opt("name")) || text(e.opt("title"))) && (0 until steps.length()).any { text(steps.opt(it)) }
    }

    /**
     * [legacy] (the text this import would otherwise write, or null) plus the file's custom
     * alternatives past the engine's cap, unchanged. Null when they cannot be stored; the
     * caller must then leave the device's customAlternatives alone.
     */
    fun parkAlternatives(raw: JSONArray, legacy: String?): String? {
        val extra = JSONArray()
        for (i in CrossPlatformImport.MAX_CUSTOM_ALTERNATIVES until raw.length()) extra.put(raw.opt(i))
        val clean = SettingsSchema.sanitize("legacy", JSONObject().put("customAlternatives", extra)) ?: return null
        return mergeLegacy(Result.success(legacy ?: "{}"), clean.toString())
    }

    /**
     * What an import does with the custom sites past the cap. [legacy] is the file's own
     * `legacy` text plus those entries, or null when they cannot be stored (the caller must
     * then leave the device's customSites alone). [count] is how many sites it sets aside.
     */
    class ParkedSites(val legacy: String?, val count: Int, val overLimit: Boolean)

    /**
     * [raw] is the file's customSites, [kept] the capped list SettingsSchema accepted and
     * [fileLegacy] the accepted `legacy` text. Null when the cap discards nothing.
     */
    fun parkCustomSites(raw: JSONArray, kept: JSONArray, fileLegacy: String?): ParkedSites? {
        if (raw.length() <= CrossPlatformImport.MAX_CUSTOM_SITES) return null
        val entries = ArrayList<Any>(raw.length())
        for (i in 0 until kept.length()) entries.add(kept.get(i))
        for (i in kept.length() until raw.length()) {
            // A parked entry only has to fit under `legacy`, where it is going.
            val one = SettingsSchema.sanitize("legacy", JSONObject().put("customSites", JSONArray().put(raw.opt(i)))) as? JSONObject
                ?: return ParkedSites(null, 0, false)
            entries.add(one.getJSONArray("customSites").get(0))
        }
        val split = CrossPlatformImport.splitCustomSites(entries.map {
            (if (it is JSONObject) it.opt("domain") else it) as? String
        })
        if (split.park.isEmpty()) return null
        val parked = JSONObject().put("customSites", JSONArray(split.park.map { entries[it] }))
        // Merged onto an object even when the file has no legacy, so repeats are removed.
        val legacy = mergeLegacy(Result.success(fileLegacy ?: "{}"), parked.toString())
            ?: return ParkedSites(null, 0, false)
        val count = JSONObject(legacy).optJSONArray("customSites")?.length() ?: 0
        return ParkedSites(legacy, count, split.overLimit)
    }

    /**
     * True when the restore would leave a profile whose own backup cannot be restored:
     * its export is over the import byte cap and bigger than the current one, or its
     * `legacy` grew from one SettingsSchema accepts (or none) into one it rejects whole
     * (a stored one already rejected does not refuse the restore). Mirrors the guard in
     * extension/backup.js. A restore that does not make things bigger is never refused.
     * [accepted] and [forced] are the values the import is about to write.
     */
    fun restoreTooLarge(
        current: Map<String, *>,
        accepted: Map<String, String>,
        forced: Map<String, String>,
        version: String,
        now: Long
    ): Boolean {
        val next = LinkedHashMap<String, Any?>(current)
        (accepted + forced).forEach { (k, v) ->
            if (k != "legacy" && k !in PassLimitChange.LIMIT_KEYS) next[k] = v
        }

        // The limit keys are not written as imported: a looser value is held.
        val limit = accepted[PassLimitChange.KEY_LIMIT]
        val cooldown = accepted[PassLimitChange.KEY_COOLDOWN]
        if (limit != null || cooldown != null) {
            fun text(key: String) = current[key] as? String
            val state = PassLimitChange.State(
                PassLimitChange.storedInt(text(PassLimitChange.KEY_LIMIT), PassLimit.MAX_DAILY_LIMIT),
                PassLimitChange.storedInt(text(PassLimitChange.KEY_COOLDOWN), PassLimit.MAX_COOLDOWN_MINUTES),
                PassLimitChange.parsePending(text(PassLimitChange.KEY_PENDING), now)
            )
            PassLimitChange.applyRaw(state, limit, cooldown, now)?.let {
                next[PassLimitChange.KEY_LIMIT] = it.limit.toString()
                next[PassLimitChange.KEY_COOLDOWN] = it.cooldown.toString()
            }
        }

        val stored = current["legacy"] as? String
        val merged = accepted["legacy"]?.let { mergeLegacy(Result.success(stored), it) }
        if (merged != null) {
            next["legacy"] = merged
            val legacy = runCatching { JSONObject(merged) }.getOrNull()
            val previous = stored?.let { runCatching { JSONObject(it) }.getOrNull() }
            val wasAccepted = previous == null || SettingsSchema.sanitize("legacy", previous) != null
            val before = previous?.toString() ?: "{}"
            if (wasAccepted && legacy != null && legacy.toString().length > before.length &&
                SettingsSchema.sanitize("legacy", legacy) == null
            ) return true
        }

        val size = exportBytes(next, version)
        return size > BackupSizes.MAX_IMPORT_BYTES && size > exportBytes(current, version)
    }

    private fun exportBytes(all: Map<String, *>, version: String): Int =
        BackupExport.render(all, version, LONGEST_TIMESTAMP).toByteArray(Charsets.UTF_8).size

    /** The longest text Instant.toString() gives, so the measured size is never short. */
    private const val LONGEST_TIMESTAMP = "0000-00-00T00:00:00.000000000Z"

    /** Parse stored JSON text into a typed value; text that is not JSON stays a String. */
    fun parseStored(raw: String): Any {
        if (!isJsonText(raw)) return raw
        return runCatching { JSONArray("[${raw.trim()}]").get(0) }.getOrDefault(raw)
    }
}
