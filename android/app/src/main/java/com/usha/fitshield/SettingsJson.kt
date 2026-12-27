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

    /** Parse stored JSON text into a typed value; text that is not JSON stays a String. */
    fun parseStored(raw: String): Any {
        if (!isJsonText(raw)) return raw
        return runCatching { JSONArray("[${raw.trim()}]").get(0) }.getOrDefault(raw)
    }
}
