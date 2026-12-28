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
     * the file does not set survive and the two customSites lists are combined,
     * stored entries first. A stored value that cannot be read or is not an
     * object is left as it is, and so is the stored one when the file's is not.
     */
    fun mergeLegacy(stored: Result<String?>, incoming: String): String? {
        if (stored.isFailure) return null
        val added = runCatching { JSONObject(incoming) }.getOrNull() ?: return null
        val text = stored.getOrNull()
        if (text == null || text.trim() == "null") return incoming
        val merged = runCatching { JSONObject(text) }.getOrNull() ?: return null
        val sites = LinkedHashMap<String, Any>()
        for (list in listOf(merged.opt("customSites"), added.opt("customSites"))) {
            val entries = when (list) {
                null, JSONObject.NULL -> emptyList<Any>()
                is JSONArray -> (0 until list.length()).map { list.get(it) }
                else -> listOf(list)
            }
            entries.forEach { sites[JSONArray().put(it).toString()] = it }
        }
        added.keys().forEach { merged.put(it, added.get(it)) }
        if (sites.isNotEmpty()) merged.put("customSites", JSONArray(sites.values.toList()))
        return merged.toString()
    }

    /**
     * True when adding the file's `legacy` would leave a profile whose own backup
     * cannot be restored: over the import byte cap, or a `legacy` that
     * SettingsSchema rejects whole. Mirrors the guard in extension/backup.js.
     * A merge that adds nothing is never refused.
     */
    fun mergeTooLarge(current: Map<String, *>, accepted: Map<String, String>): Boolean {
        val incoming = accepted["legacy"] ?: return false
        val stored = current["legacy"] as? String
        val merged = mergeLegacy(Result.success(stored), incoming) ?: return false
        val legacy = runCatching { JSONObject(merged) }.getOrNull() ?: return false
        val before = stored?.let { runCatching { JSONObject(it).toString() }.getOrNull() } ?: "{}"
        if (legacy.toString().length <= before.length) return false
        if (SettingsSchema.sanitize("legacy", legacy) == null) return true
        val settings = JSONObject()
        (current + accepted + ("legacy" to merged)).forEach { (k, v) ->
            if (k in DEVICE_LOCAL_KEYS || v !is String) return@forEach
            runCatching { settings.put(k, parseStored(v)) }
        }
        val size = JSONObject().put("settings", settings).toString(2).toByteArray(Charsets.UTF_8).size
        return size > BackupSizes.MAX_IMPORT_BYTES - BACKUP_HEADER_BYTES
    }

    /** Room for the wrapper fields BackupExport adds around `settings`. */
    private const val BACKUP_HEADER_BYTES = 512

    /** Parse stored JSON text into a typed value; text that is not JSON stays a String. */
    fun parseStored(raw: String): Any {
        if (!isJsonText(raw)) return raw
        return runCatching { JSONArray("[${raw.trim()}]").get(0) }.getOrDefault(raw)
    }
}
