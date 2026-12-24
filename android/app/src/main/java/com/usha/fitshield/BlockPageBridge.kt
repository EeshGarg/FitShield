package com.usha.fitshield

import android.app.Activity
import android.content.Context
import android.net.Uri
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * The reduced `Android` bridge for the block screen.
 *
 * block.html loads android-shim.js, i18n.js, recipes.js, theme.js and block.js.
 * Between them they call exactly these native methods: storageGet /
 * storageGetMany (settings, stats, language), storageSet (the language choice),
 * storageKeys (the shim's get-all path), getVersion, getUiLanguage and openUrl
 * (the fitshield.net link). Nothing else is reachable from this screen: no
 * storageClear / storageRemove, no import / export, no keep-alive switch, no
 * consent recorder or withdrawal, no settings deep links. The screen's own
 * actions (unlock, leave, open FitShield) live on the separate `AndroidBlock`
 * bridge in [BlockActivity].
 *
 * Writes are further limited: [SettingsJson.DEVICE_LOCAL_KEYS] (the accessibility
 * consent, active app unlocks, the keep-alive switch, ...) can never be written
 * from here, so a page that somehow ran in this WebView could not grant itself an
 * unlock or forge consent.
 *
 * Holds the Activity weakly so a retained bridge cannot keep a destroyed Activity alive.
 */
class BlockPageBridge(activity: Activity) {

    private val activityRef = WeakReference(activity)
    private val context: Context = activity.applicationContext
    private val prefs = context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)

    @JavascriptInterface
    fun storageGet(key: String): String? = prefs.getString(key, null)

    @JavascriptInterface
    fun storageGetMany(keysJson: String): String {
        val keys = runCatching { JSONArray(keysJson) }.getOrNull() ?: JSONArray()
        val out = JSONObject()
        for (i in 0 until keys.length()) {
            val key = keys.optString(i, "")
            if (key.isEmpty()) continue
            val value = runCatching { prefs.getString(key, null) }.getOrNull() ?: continue
            out.put(key, value)
        }
        return out.toString()
    }

    @JavascriptInterface
    fun storageSet(key: String, value: String): String {
        // Returns {"ok":true} or {"ok":false,"reason":"protected_key"|"save_failed"}
        // (the old void signature is call-compatible; callers may ignore it).
        if (key in SettingsJson.DEVICE_LOCAL_KEYS || WebAppBridge.isPageProtected(key, value)) return """{"ok":false,"reason":"protected_key"}"""
        val written = runCatching { StatsStore.withWrite(false) { prefs.edit().putString(key, value).commit() } }.getOrDefault(false)
        return if (written) """{"ok":true}""" else """{"ok":false,"reason":"save_failed"}"""
    }

    @JavascriptInterface
    fun storageKeys(): String = JSONArray(prefs.all.keys.toList()).toString()

    @JavascriptInterface
    fun getVersion(): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
            .getOrDefault("") ?: ""

    @JavascriptInterface
    fun getUiLanguage(): String =
        context.resources.configuration.locales[0].toLanguageTag().replace('-', '_')

    @JavascriptInterface
    fun openUrl(url: String): String {
        val parsed = runCatching { Uri.parse(url) }.getOrNull()
        if (parsed == null || !WebViewSecurity.isOpenableExternally(parsed)) return """{"ok":false,"reason":"blocked_url"}"""
        val activity = activityRef.get() ?: return """{"ok":false,"reason":"no_activity"}"""
        activity.runOnUiThread { WebViewSecurity.openHttps(activity, parsed) }
        return """{"ok":true}"""
    }

    /** The block screen's whole message surface (see [NativeBridgeRouter]); a subset of the dashboard's. */
    internal fun methods(): Map<String, NativeMethod> {
        val str = NativeBridgeRouter.Companion::str
        val obj = NativeBridgeRouter.Companion::obj
        return mapOf(
            "storageGet" to { a -> storageGet(str(a, 0)) },
            "storageGetMany" to { a -> storageGetMany(str(a, 0)) },
            "storageSet" to { a -> obj(storageSet(str(a, 0), str(a, 1))) },
            "storageKeys" to { _ -> storageKeys() },
            "getVersion" to { _ -> getVersion() },
            "getUiLanguage" to { _ -> getUiLanguage() },
            "openUrl" to { a -> obj(openUrl(str(a, 0))) }
        )
    }

    internal fun bootValues(): JSONObject = JSONObject()
        .put("uiLanguage", getUiLanguage())
        .put("version", getVersion())
        .put("sdkInt", android.os.Build.VERSION.SDK_INT)
}
