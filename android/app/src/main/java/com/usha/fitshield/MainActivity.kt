package com.usha.fitshield

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject

/**
 * Hosts the FitShield web UI in a WebView. The UI is the SAME web codebase used
 * by the browser extension; it talks to the host through fitshield.* implemented
 * by android-shim.js over the [WebAppBridge] (exposed as `Android`).
 *
 * Assets are served from https://appassets.androidplatform.net/assets/... via
 * WebViewAssetLoader so fetch() of the bundled _locales works under a normal
 * https origin (file:// fetch is blocked in modern WebView).
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var importDialog: AlertDialog? = null
    private var nativeBridge: NativeBridge? = null

    // Registered at construction (before STARTED) as the ActivityResult API requires.
    // The backup text is rebuilt from current settings when the result arrives, so
    // nothing sensitive is held in a field and a recreated Activity still works.
    private val exportLauncher = registerForActivityResult(
        ActivityResultContracts.CreateDocument(BackupExport.MIME)
    ) { uri -> onExportDestinationChosen(uri) }
    private val importLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { r ->
        if (r.resultCode == Activity.RESULT_OK) {
            val uri = r.data?.data
            if (uri != null) importSettingsFrom(uri)
            else reportResult("importSettings", false, "invalid_backup", message = getString(R.string.import_failed, getString(R.string.import_reason_invalid)))
        } else {
            reportResult("importSettings", false, "cancelled")
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        WindowInsetsSupport.updateBarContrast(this)   // uiMode is handled here, not by recreation
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Edge-to-edge: draw the app gradient behind the status/nav bars and make
        // both transparent (One UI weather style). Content is kept clear of the
        // bars by padding the WebView container (WindowInsetsSupport).

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        // Debug builds only: allow chrome://inspect remote WebView debugging so
        // the UI is inspectable during development. Never enabled in release.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)

        webView = WebView(this)
        webView.setBackgroundColor(Color.TRANSPARENT)   // the themed window background shows through
        WindowInsetsSupport.install(this, webView)

        WebViewSecurity.harden(webView)
        // A new page load (first load, reload, import) has not registered its listener yet.
        webView.webViewClient = WebViewSecurity.client(this, assetLoader) { pageHandlesResults = false }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) Log.d("FitShieldWeb", "${m.messageLevel()} ${m.message()} @${m.sourceId()}:${m.lineNumber()}")
                return true
            }
        }
        // Preferred: a message listener pinned to the bundled origin, so no other
        // frame can reach native code. Fallback (a WebView too old for the listener
        // or document-start scripts; minSdk 26 does not guarantee a current WebView):
        // the legacy @JavascriptInterface bridge, safe only because WebViewSecurity
        // already confines the WebView to the bundled origin.
        val bridge = WebAppBridge(this)
        nativeBridge = NativeBridge.install(webView, NativeBridgeRouter(bridge.methods()), bridge.bootValues())
        if (nativeBridge == null) webView.addJavascriptInterface(bridge, "Android")
        webView.loadUrl(WebViewSecurity.START_URL)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        reconcileKeepAlive()
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        pageHandlesResults = false
        importDialog?.dismiss()
        importDialog = null
        nativeBridge?.close()
        nativeBridge = null
        WebViewSecurity.destroy(webView, "Android")
        super.onDestroy()
    }

    /**
     * Make the keep-alive foreground service match the user's saved choice.
     *
     * The switch is a stored preference, but the service it controls does not
     * survive a reboot or an app update (FitShield declares no boot receiver and
     * no RECEIVE_BOOT_COMPLETED), so "on" could silently mean "not running". Opening
     * the app is the one moment that is both foreground (a foreground service may
     * start) and user-initiated, so reconcile here. Never throws.
     */
    private fun reconcileKeepAlive() {
        val on = getSharedPreferences("fitshield", Context.MODE_PRIVATE)
            .getString("keepAliveEnabled", null)?.trim('"') == "true"
        runCatching {
            if (on) AppBlockKeepAliveService.start(applicationContext)
            else AppBlockKeepAliveService.stop(applicationContext)
        }
    }

    /**
     * Ask for POST_NOTIFICATIONS (Android 13+), once, when the user switches on
     * the optional background keep-alive — the only feature that posts a
     * notification. Declared-but-never-requested would mean always denied.
     * Never a blocker: the keep-alive starts either way, and if the user
     * declines, [WebAppBridge.notificationsEnabled] lets the dashboard say so.
     */
    fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val permission = android.Manifest.permission.POST_NOTIFICATIONS
        if (ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED) return
        runCatching { ActivityCompat.requestPermissions(this, arrayOf(permission), REQUEST_NOTIFICATIONS) }
    }

    /** Called from the bridge when the user taps Import: open a JSON document. */
    fun requestImportSettings() {
        val pick = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/json", "text/plain", "text/*"))
        runCatching { importLauncher.launch(pick) }
            .onFailure { reportResult("importSettings", false, "no_handler", message = getString(R.string.import_no_file_picker)) }
    }

    /**
     * Called from the bridge when the user taps Export: ask where to save a real
     * file (Storage Access Framework, no permission). With no document provider on
     * the device, fall back to the share sheet so export still works.
     */
    fun requestExportSettings() {
        runCatching { exportLauncher.launch(BackupExport.FILE_NAME) }
            .onFailure { shareExport() }
    }

    private fun onExportDestinationChosen(uri: Uri?) {
        if (uri == null) {
            reportResult("exportSettings", false, "cancelled")
            return
        }
        val saved = runCatching { BackupExport.writeVerified(contentResolver, uri, BackupExport.build(this)) }
            .getOrDefault(false)
        if (saved) reportResult("exportSettings", true, null, message = getString(R.string.export_saved))
        else reportResult("exportSettings", false, "write_failed", message = getString(R.string.export_write_failed))
    }

    private fun shareExport() {
        val shared = runCatching {
            val send = Intent(Intent.ACTION_SEND).setType(BackupExport.MIME)
                .putExtra(Intent.EXTRA_TITLE, BackupExport.FILE_NAME)
                .putExtra(Intent.EXTRA_TEXT, BackupExport.build(this))
            startActivity(Intent.createChooser(send, getString(R.string.export_chooser_title)))
        }.isSuccess
        if (shared) reportResult("exportSettings", true, null)
        else reportResult("exportSettings", false, "no_handler", message = getString(R.string.export_no_handler))
    }

    /**
     * Record a native action's outcome, tell the page (a `fitshield:native-result`
     * event; see the contract in WebAppBridge.kt) and, for a real failure, tell
     * the user with a toast. A user backing out ("cancelled") is neither. Returns
     * the result JSON. Only fixed reason codes travel here, never user data.
     */
    fun reportResult(
        action: String, ok: Boolean, reason: String?, count: Int? = null,
        message: String? = null
    ): String {
        val json = WebAppBridge.resultJson(action, ok, reason, count)
        WebAppBridge.lastResultJson = json
        val text = when {
            message != null -> message
            !ok && reason != "cancelled" -> getString(genericFailureMessage(reason))
            else -> null
        }
        // The page shows failures itself once it has acknowledged its listener; the
        // native toast is only for failures no page can show (not acknowledged,
        // activity finishing/destroyed). The result is still queued for lastResult().
        val pageShowsIt = pageHandlesResults && !isFinishing && !isDestroyed
        if (text != null && !(pageShowsIt && !ok)) toast(text)
        runOnUiThread {
            if (!isDestroyed) {
                // json is built by JSONObject from fixed codes, so it is a valid JS literal.
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('fitshield:native-result',{detail:$json}))", null
                )
            }
        }
        return json
    }

    /** Set by the bridge's resultListenerReady(); cleared on every page load. */
    @Volatile
    var pageHandlesResults: Boolean = false

    private fun genericFailureMessage(reason: String?): Int = when (reason) {
        "consent_required" -> R.string.native_consent_required
        "protected_key", "save_failed" -> R.string.native_save_failed
        "blocked_url" -> R.string.native_blocked_url
        "no_activity" -> R.string.native_no_activity
        else -> R.string.native_cannot_open
    }

    /**
     * Read a FitShield JSON backup, validate it, ask the user to confirm (as the
     * extension's settings page does), then merge its settings into the SAME
     * SharedPreferences the web UI and the app-blocking service use, and reload.
     *
     * The file is hostile input (same stance as extension/backup.js):
     *  - size capped at MAX_IMPORT_BYTES (2 MB, the extension's cap);
     *  - `_type` must match and `schema` must not be newer than IMPORT_MAX_SCHEMA;
     *  - only user settings are written: key names must look like settings keys and
     *    must not be in [IMPORT_EXCLUDED_KEYS] (device-local / native-internal state,
     *    and the accessibility consent, which must be given on THIS device).
     *    An explicit exclusion set is used rather than an allowlist because the web
     *    UI stores many keys through android-shim.js (theme, app limits, allow list,
     *    stats...) and an allowlist would silently drop any not enumerated.
     *
     * Value format (see [encodeForStore]): the web shim JSON.parses every stored
     * value. New Android exports are typed (`"valueFormat":"typed"`) and extension
     * backups are typed too, so every String is a real string and is JSON-quoted on
     * import. Android 1.0 exports (no marker, `schema` 1, no `keyCount`) emitted
     * stored JSON text as strings (`"\"dark\""`, `"true"`), so in that legacy format a
     * String that is already valid JSON text is kept verbatim.
     */
    private fun importSettingsFrom(uri: Uri) {
        val result = runCatching {
            val bytes = contentResolver.openInputStream(uri)?.use {
                // Read at most MAX_IMPORT_BYTES + 1 so an arbitrary file cannot exhaust memory.
                it.readNBytesCompat(MAX_IMPORT_BYTES + 1)
            } ?: throw IllegalStateException("empty")
            require(bytes.size <= MAX_IMPORT_BYTES) { "backup too large" }
            val text = bytes.toString(Charsets.UTF_8)

            val backup = JSONObject(text)
            require(backup.optString("_type") == "fitshield-settings-backup") { "not a FitShield backup" }
            require(backup.optInt("schema", 1) <= IMPORT_MAX_SCHEMA) { "newer backup format" }
            val settings = backup.optJSONObject("settings") ?: throw IllegalStateException("no settings")

            val legacy = backup.optString("valueFormat") != "typed" &&
                backup.optInt("schema", 1) == 1 && !backup.has("keyCount")

            // Only known user-setting keys are accepted; everything else is skipped.
            val accepted = LinkedHashMap<String, String>()
            var skipped = 0
            val keys = settings.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (key == WebAppBridge.ACCESSIBILITY_CONSENT_KEY) continue   // consent is never imported
                if (!IMPORT_KEY_PATTERN.matches(key) || key in IMPORT_EXCLUDED_KEYS) continue
                if (accepted.size >= MAX_IMPORT_KEYS) break
                // Every field goes through the ONE canonical table (SettingsSchema):
                // unknown keys and wrong-typed values are skipped, the device keeps its
                // current value for them, and numbers/strings/lists are clamped.
                var raw = settings.get(key)
                if (legacy && raw is String && SettingsJson.isJsonText(raw)) raw = SettingsJson.parseStored(raw)
                val checked = SettingsSchema.sanitize(key, raw)
                if (checked == null) { skipped++; continue }
                accepted[key] = encodeForStore(checked, false)
            }
            require(accepted.isNotEmpty()) { "no valid settings" }
            ImportPlan(accepted, skipped)
        }

        result.onSuccess { plan ->
            val accepted = plan.accepted
            val count = accepted.size
            val skippedNote = if (plan.skipped > 0)
                resources.getQuantityString(R.plurals.import_dialog_skipped_note, plan.skipped, plan.skipped) else ""
            importDialog?.dismiss()
            importDialog = AlertDialog.Builder(this)
                .setTitle(R.string.import_dialog_title)
                .setMessage(resources.getQuantityString(R.plurals.import_dialog_message, count, count) + skippedNote)
                .setPositiveButton(R.string.import_dialog_confirm) { _, _ ->
                    val editor = getSharedPreferences("fitshield", Context.MODE_PRIVATE).edit()
                    accepted.forEach { (k, v) -> editor.putString(k, v) }
                    // commit(): the success claim below is only true if it reached disk.
                    val written = runCatching { StatsStore.withWrite(true) { editor.commit() } }.getOrDefault(false)
                    if (!written) {
                        reportResult("importSettings", false, "save_failed", message = getString(R.string.import_save_failed))
                        return@setPositiveButton
                    }
                    toast(
                        resources.getQuantityString(R.plurals.import_done, count, count) +
                            if (plan.skipped > 0) getString(R.string.import_done_skipped_suffix, plan.skipped) else ""
                    )
                    reportResult("importSettings", true, null, count = count, message = null)
                    webView.reload()
                }
                .setNegativeButton(R.string.import_dialog_cancel) { _, _ -> reportResult("importSettings", false, "cancelled") }
                .show()
        }.onFailure {
            Log.w("FitShieldWeb", "Import failed", it)
            val why = when (it.message) {
                "backup too large" -> R.string.import_reason_too_large
                "newer backup format" -> R.string.import_reason_newer
                "no valid settings", "no settings" -> R.string.import_reason_no_settings
                else -> R.string.import_reason_invalid
            }
            val code = when (why) {
                R.string.import_reason_too_large -> "too_large"
                R.string.import_reason_newer -> "newer_format"
                R.string.import_reason_no_settings -> "no_settings"
                else -> "invalid_backup"
            }
            reportResult("importSettings", false, code, message = getString(R.string.import_failed, getString(why)))
        }
    }

    private class ImportPlan(val accepted: Map<String, String>, val skipped: Int)

    private fun java.io.InputStream.readNBytesCompat(limit: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (out.size() < limit) {
            val n = read(buf, 0, minOf(buf.size, limit - out.size()))
            if (n < 0) break
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    // Reproduce the JSON.stringify form the web shim stores (android-shim.js
    // JSON.parses every value). Typed formats (extension backups, Android exports
    // with valueFormat=typed): a String is a real string, so it is JSON-quoted.
    // Legacy Android 1.0 format: a String that is already valid JSON text is kept
    // verbatim, any other String is quoted (never stored bare, which would read as unset).
    private fun encodeForStore(value: Any?, legacy: Boolean): String = when (value) {
        JSONObject.NULL -> "null"
        is JSONObject -> value.toString()
        is JSONArray -> value.toString()
        is String -> if (legacy && SettingsJson.isJsonText(value)) value.trim() else JSONObject.quote(value)
        is Boolean -> value.toString()
        is Int -> value.toString()
        is Long -> value.toString()
        is Double -> if (!value.isInfinite() && value == Math.floor(value)) value.toLong().toString() else value.toString()
        else -> value.toString()
    }

    private fun toast(message: String) {
        runOnUiThread { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    }

    companion object {
        private const val REQUEST_NOTIFICATIONS = 1003
        private const val MAX_IMPORT_BYTES = 2 * 1024 * 1024   // matches extension/backup.js MAX_BYTES
        private const val MAX_IMPORT_KEYS = 500
        private const val IMPORT_MAX_SCHEMA = 2                 // matches extension/backup.js SCHEMA_VERSION
        private val IMPORT_KEY_PATTERN = Regex("^[A-Za-z][A-Za-z0-9_]{0,63}$")
        private val IMPORT_EXCLUDED_KEYS = SettingsJson.DEVICE_LOCAL_KEYS
    }
}
