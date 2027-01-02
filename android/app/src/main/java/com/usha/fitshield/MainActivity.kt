package com.usha.fitshield

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.DocumentsContract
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

    // All file I/O and PBKDF2 run here, never on the main thread (a slow cloud document
    // provider or 600,000 PBKDF2 rounds would otherwise freeze or ANR the UI).
    private val ioExecutor: java.util.concurrent.ExecutorService = java.util.concurrent.Executors.newSingleThreadExecutor()

    // PBKDF2 for a held backup runs here, apart from ioExecutor: it is not interruptible
    // (a hostile envelope can ask for millions of rounds), so after Cancel an abandoned
    // derivation must not queue the next Import (file read) or Export behind it.
    private val decryptExecutor: java.util.concurrent.ExecutorService = java.util.concurrent.Executors.newSingleThreadExecutor()

    // In-flight guards: a repeated tap (or page call) while one import/export runs is ignored.
    private val importInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val exportInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val decrypting = java.util.concurrent.atomic.AtomicBoolean(false)

    // An encrypted backup waiting for its passphrase: the file's bytes as read, still
    // encrypted (no plaintext, key or passphrase). Memory only, never written to disk.
    // The generation token makes a decrypt that finishes after cancelImport() a no-op.
    private var heldBackup: ByteArray? = null
    private val importGeneration = java.util.concurrent.atomic.AtomicInteger(0)
    // elapsedRealtime() (counts deep sleep, ignores clock changes) when the file was picked.
    // Past HELD_BACKUP_MS from then, the bytes do not stay through a stop.
    private var heldPickedAt = 0L
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val expireHeldBackup = Runnable { clearHeldBackup() }

    // Ciphertext of an encrypted export, held only between the encrypt step and the file picker.
    private var pendingExportText: String? = null

    // True from the request for an encrypted export (before encryption) until its picker
    // result, share fallback or failure. Saved in instance state (the flag only, never the
    // text), so a recreated Activity that lost the ciphertext fails instead of writing plaintext.
    private var pendingExportEncrypted = false

    // True while work whose result this Activity must deliver is on ioExecutor. If the
    // Activity goes away first, the drop is reported once (onDestroy runs before a
    // recreated page reads lastResult()). Main thread only.
    private var encryptingExport = false
    private var readingImport = false

    // Registered at construction (before STARTED) as the ActivityResult API requires.
    // A plaintext backup is built from current settings when the result arrives, so a
    // recreated Activity still works; an encrypted one cannot be rebuilt (no passphrase).
    private val exportLauncher = registerForActivityResult(
        ActivityResultContracts.CreateDocument(BackupExport.MIME)
    ) { uri -> onExportDestinationChosen(uri) }
    private val importLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { r ->
        if (r.resultCode == Activity.RESULT_OK) {
            val uri = r.data?.data
            if (uri != null) importSettingsFrom(uri)
            else {
                importInFlight.set(false)
                reportResult("importSettings", false, "invalid_backup", message = getString(R.string.import_failed, getString(R.string.import_reason_invalid)))
            }
        } else {
            importInFlight.set(false)
            reportResult("importSettings", false, "cancelled")
        }
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        WindowInsetsSupport.updateBarContrast(this)   // uiMode is handled here, not by recreation
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingExportEncrypted = savedInstanceState?.getBoolean(STATE_EXPORT_ENCRYPTED) ?: false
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
        webView.webViewClient = WebViewSecurity.client(this, assetLoader) {
            pageHandlesResults = false
            // The page that asked for the passphrase is gone, so the held bytes have no owner.
            clearHeldBackup()
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) Log.d("FitShieldWeb", "${m.messageLevel()} ${m.message()} @${m.sourceId()}:${m.lineNumber()}")
                return true
            }
        }
        webView.addJavascriptInterface(WebAppBridge(this), "Android")
        webView.loadUrl(WebViewSecurity.START_URL)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_EXPORT_ENCRYPTED, pendingExportEncrypted)
    }

    override fun onStart() {
        super.onStart()
        // The posted expiry does not count deep sleep, so the deadline is checked again here.
        mainHandler.removeCallbacks(expireHeldBackup)
        if (heldBackup != null && heldBackupTimeLeft() <= 0) clearHeldBackup()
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

    override fun onStop() {
        // A backup waiting at the passphrase prompt stays for a bounded time, so the user
        // can fetch the passphrase from another app. A file still being read is dropped, and
        // so is a decrypt still running, so the waiting page is told. Not in
        // clearHeldBackup(): Cancel and a new import stay silent.
        // (An export in flight is unaffected: it uses pendingExportText, not heldBackup.)
        val decryptDropped = decrypting.get()
        val timeLeft = heldBackupTimeLeft()
        if (heldBackup != null && !decryptDropped && !isFinishing && timeLeft > 0) {
            mainHandler.postDelayed(expireHeldBackup, timeLeft)
        } else {
            clearHeldBackup()
        }
        if (decryptDropped) reportResult("importSettings", false, "import_expired", message = getString(R.string.native_no_activity))
        super.onStop()
    }

    override fun onDestroy() {
        pageHandlesResults = false
        importDialog?.setOnDismissListener(null)
        importDialog?.dismiss()
        importDialog = null
        clearHeldBackup()
        pendingExportText = null
        // Reported here, not only by the late callback: a recreated page may load first.
        if (encryptingExport) {
            encryptingExport = false
            reportResult("exportSettings", false, "export_expired", message = getString(R.string.export_write_failed))
        }
        if (readingImport) {
            readingImport = false
            reportResult("importSettings", false, "import_expired", message = getString(R.string.native_no_activity))
        }
        ioExecutor.shutdownNow()
        decryptExecutor.shutdownNow()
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
        if (!importInFlight.compareAndSet(false, true)) return   // one picker at a time
        clearHeldBackup()   // a new import replaces a backup that was waiting for its passphrase
        val pick = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/json", "text/plain", "text/*"))
        runCatching { importLauncher.launch(pick) }
            .onFailure {
                importInFlight.set(false)
                reportResult("importSettings", false, "no_handler", message = getString(R.string.import_no_file_picker))
            }
    }

    private fun heldBackupTimeLeft(): Long = heldPickedAt + HELD_BACKUP_MS - SystemClock.elapsedRealtime()

    /** Drop the held encrypted backup (zeroed) and invalidate any decrypt still running. */
    private fun clearHeldBackup() {
        mainHandler.removeCallbacks(expireHeldBackup)
        importGeneration.incrementAndGet()
        heldBackup?.fill(0)
        heldBackup = null
        // A superseded decrypt returns at its generation check without touching this flag,
        // so the flag is released here. A decrypt that finishes late is stale (its generation
        // no longer matches) and never resets the flag of a NEWER in-flight decrypt.
        decrypting.set(false)
    }

    /** Bridge cancelImport(): forget the held backup; a running decrypt will not apply. */
    fun cancelHeldImport() {
        clearHeldBackup()
        decrypting.set(false)
    }

    /**
     * Bridge importWithPassphrase(): decrypt the held bytes off the main thread, then run the
     * normal import validation. wrongPassphraseOrCorrupt keeps the bytes for a retry; every
     * other outcome clears them. The passphrase is only ever a local, never stored or logged.
     */
    fun importWithPassphrase(passphrase: String) {
        // Null once a stop (see onStop) or a page reload dropped the bytes: the file itself may be fine.
        val held = heldBackup
        if (held == null) {
            reportResult("importSettings", false, "import_expired", message = getString(R.string.native_no_activity))
            return
        }
        if (!decrypting.compareAndSet(false, true)) return   // already decrypting: ignore a repeat
        val generation = importGeneration.get()
        decryptExecutor.execute {
            val outcome = runCatching { BackupEnvelope.decrypt(held.toString(Charsets.UTF_8), passphrase) }
            runOnUiThread {
                if (generation != importGeneration.get()) return@runOnUiThread   // cancelled meanwhile
                decrypting.set(false)
                outcome.onSuccess { text ->
                    clearHeldBackup()
                    importInFlight.set(true)
                    planAndPresentImport(text)
                }.onFailure { e ->
                    val code = (e as? BackupCrypto.CryptoException)?.code ?: "invalidEnvelope"
                    if (code != "wrongPassphraseOrCorrupt") clearHeldBackup()
                    reportResult("importSettings", false, code, message = getString(R.string.import_failed, getString(R.string.import_reason_invalid)))
                }
            }
        }
    }

    /**
     * Called from the bridge when the user taps Export: ask where to save a real
     * file (Storage Access Framework, no permission). With no document provider on
     * the device, fall back to the share sheet so export still works.
     */
    fun requestExportSettings(passphrase: String) {
        // Queued by the bridge: the Activity may be gone, and ioExecutor shut down with it.
        if (isDestroyed) return
        if (!exportInFlight.compareAndSet(false, true)) return   // one export at a time
        // Set before encrypting: state saved while PBKDF2 runs must already say "encrypted".
        pendingExportEncrypted = passphrase.isNotEmpty()
        if (passphrase.isEmpty()) {
            launchExport(BackupExport.FILE_NAME)
            return
        }
        // Encrypt (PBKDF2 at 600,000 rounds) off the main thread, then offer the save dialog.
        encryptingExport = true
        ioExecutor.execute {
            val sealed = runCatching { BackupCrypto.encrypt(BackupExport.build(this), passphrase) }
            runOnUiThread {
                // No picker or held text on an Activity that is going away; the drop is reported.
                if (isFinishing || isDestroyed) {
                    pendingExportEncrypted = false
                    exportInFlight.set(false)
                    if (encryptingExport) {   // false once onDestroy() reported it
                        encryptingExport = false
                        reportResult("exportSettings", false, "export_expired", message = getString(R.string.export_write_failed))
                    }
                    return@runOnUiThread
                }
                encryptingExport = false
                sealed.onSuccess { text ->
                    pendingExportText = text
                    launchExport(BackupExport.ENCRYPTED_FILE_NAME)
                }.onFailure { e ->
                    pendingExportEncrypted = false
                    exportInFlight.set(false)
                    val code = (e as? BackupCrypto.CryptoException)?.code ?: "cryptoUnavailable"
                    reportResult("exportSettings", false, code, message = getString(R.string.export_write_failed))
                }
            }
        }
    }

    private fun launchExport(fileName: String) {
        runCatching { exportLauncher.launch(fileName) }
            .onFailure { shareExport() }
    }

    private fun onExportDestinationChosen(uri: Uri?) {
        val sealed = pendingExportText
        pendingExportText = null
        val encrypted = pendingExportEncrypted
        pendingExportEncrypted = false
        if (uri == null) {
            exportInFlight.set(false)
            reportResult("exportSettings", false, "cancelled")
            return
        }
        if (encrypted && sealed == null) {
            // Recreated while the picker was open: the ciphertext is gone. Never write plaintext.
            ioExecutor.execute {
                deleteIfEmpty(uri)
                exportInFlight.set(false)
                reportResult("exportSettings", false, "export_expired", message = getString(R.string.export_write_failed))
            }
            return
        }
        // The write and its read-back are file I/O: off the main thread.
        ioExecutor.execute {
            val saved = runCatching { BackupExport.writeVerified(contentResolver, uri, sealed ?: BackupExport.build(this)) }
                .getOrDefault(false)
            // A new document that could not be opened is still there, empty.
            if (!saved) deleteIfEmpty(uri)
            exportInFlight.set(false)
            if (saved) reportResult("exportSettings", true, null, message = getString(R.string.export_saved))
            else reportResult("exportSettings", false, "write_failed", message = getString(R.string.export_write_failed))
        }
    }

    /**
     * Remove the document the picker just created. Only when it is empty: the user may
     * have picked an existing file to overwrite, and that older backup must survive.
     */
    private fun deleteIfEmpty(uri: Uri) {
        runCatching {
            val empty = contentResolver.openInputStream(uri)?.use { it.read() == -1 } ?: false
            if (empty) DocumentsContract.deleteDocument(contentResolver, uri)
        }
    }

    private fun shareExport() {
        val sealed = pendingExportText
        pendingExportText = null
        // Only reached straight from launchExport, so an encrypted export still has its text.
        pendingExportEncrypted = false
        val shared = runCatching {
            val send = Intent(Intent.ACTION_SEND).setType(BackupExport.MIME)
                .putExtra(Intent.EXTRA_TITLE, if (sealed != null) BackupExport.ENCRYPTED_FILE_NAME else BackupExport.FILE_NAME)
                .putExtra(Intent.EXTRA_TEXT, sealed ?: BackupExport.build(this))
            startActivity(Intent.createChooser(send, getString(R.string.export_chooser_title)))
        }.isSuccess
        exportInFlight.set(false)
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
        message: String? = null, notCarried: List<String> = emptyList(), status: String? = null,
        parkedCustomSites: Int = 0, parkedOverLimit: Boolean = false, parkedCustomAlternatives: Int = 0
    ): String {
        val json = WebAppBridge.resultJson(
            action, ok, reason, count, notCarried, status, parkedCustomSites, parkedOverLimit, parkedCustomAlternatives
        )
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
     *  - size capped at MAX_IMPORT_BYTES (2 MB plain, 4 MB for an encrypted envelope: the extension's caps);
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
        // openInputStream and the read can block on a cloud provider: off the main thread.
        val generation = importGeneration.get()
        heldPickedAt = SystemClock.elapsedRealtime()
        readingImport = true
        ioExecutor.execute {
            val read = runCatching {
                val bytes = contentResolver.openInputStream(uri)?.use {
                    // Read at most the largest cap + 1 so an arbitrary file cannot exhaust memory.
                    it.readNBytesCompat(MAX_ENCRYPTED_IMPORT_BYTES + 1)
                } ?: throw IllegalStateException("empty")
                val encrypted = BackupEnvelope.isEncrypted(bytes.toString(Charsets.UTF_8))
                require(bytes.size <= importByteCap(encrypted)) { "backup too large" }
                bytes
            }
            runOnUiThread { onImportBytesRead(read, generation) }
        }
    }

    private fun onImportBytesRead(read: Result<ByteArray>, generation: Int) {
        // No dialog and no held bytes on an Activity that is going away.
        if (isFinishing || isDestroyed) {
            importInFlight.set(false)
            read.getOrNull()?.fill(0)
            if (readingImport) {   // false once onDestroy() reported it
                readingImport = false
                reportResult("importSettings", false, "import_expired", message = getString(R.string.native_no_activity))
            }
            return
        }
        readingImport = false
        val bytes = read.getOrElse {
            reportImportFailure(it)
            return
        }
        val text = bytes.toString(Charsets.UTF_8)
        if (BackupEnvelope.isEncrypted(text)) {
            // onStop() or a page reload since the read began means nobody can finish this
            // import, so the bytes are not held. A plaintext import needs no page and
            // goes on (a recreated Activity loads its page while the file is read).
            if (generation != importGeneration.get()) {
                bytes.fill(0)
                importInFlight.set(false)
                reportResult("importSettings", false, "import_expired", message = getString(R.string.native_no_activity))
                return
            }
            // Do NOT import: keep the bytes in memory only and ask the page for the passphrase.
            clearHeldBackup()
            heldBackup = bytes
            importInFlight.set(false)
            reportResult("import", true, null, status = "needs_passphrase")
            return
        }
        planAndPresentImport(text)
    }

    private fun planAndPresentImport(text: String) {
        val result = runCatching {
            val backup = JSONObject(text)
            require(backup.optString("_type") == "fitshield-settings-backup") { "not a FitShield backup" }
            // Double, not optInt: a huge schema would wrap to 1 and pass.
            val schema = backup.optDouble("schema", 1.0)
            require(schema <= IMPORT_MAX_SCHEMA) { "newer backup format" }
            val settings = backup.optJSONObject("settings") ?: throw IllegalStateException("no settings")

            val legacy = backup.optString("valueFormat") != "typed" &&
                schema == 1.0 && !backup.has("keyCount")

            // Only known user-setting keys are accepted; everything else is skipped.
            val accepted = LinkedHashMap<String, String>()
            var skipped = 0
            // Settings the other platform wrote that this device cannot carry exactly.
            val notCarried = LinkedHashSet<String>()
            // Written on commit but not counted as imported (a safety fallback, not a setting the file carried).
            val forced = LinkedHashMap<String, String>()
            var scheduleChecked: JSONObject? = null
            var themeRaw: JSONObject? = null
            var sitesRaw: JSONArray? = null
            var alternativesRaw: JSONArray? = null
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
                // The list caps count usable entries, so those go first.
                if (raw is JSONArray && (key == "customSites" || key == "customAlternatives")) {
                    raw = SettingsJson.acceptedFirst(key, raw)
                }
                val checked = SettingsSchema.sanitize(key, raw)
                if (key == "schedule" && checked is JSONObject) { scheduleChecked = checked; continue }   // consumed below, never stored
                if (key == "theme" && raw is JSONObject) { themeRaw = raw; continue }                                      // the extension's theme object: mapped below
                if (key == "customAlternatives") alternativesRaw = raw as? JSONArray
                if (checked == null) {
                    skipped++
                    if (key == "legacy" || key == "customAlternatives") notCarried.add(key)
                    continue
                }
                if (SettingsSchema.dropsEntries(key, raw, checked)) {
                    notCarried.add(key)
                    // Nothing usable at all: writing it would empty what the device has.
                    if ((checked as? JSONArray)?.length() == 0 || (checked as? JSONObject)?.length() == 0) { skipped++; continue }
                }
                accepted[key] = encodeForStore(checked, false)
                if (key == "customSites") sitesRaw = raw as? JSONArray
            }
            val prefs = getSharedPreferences("fitshield", Context.MODE_PRIVATE)
            // False when the stored `legacy` cannot be read or added to, so it is left as it is.
            fun storable(text: String?): Boolean = text != null &&
                SettingsJson.mergeLegacy(runCatching { prefs.getString("legacy", null) }, text) != null
            if ("legacy" in accepted && !storable(accepted["legacy"])) {
                accepted.remove("legacy")
                notCarried.add("legacy"); skipped++
            }
            // Sites past the cap are saved under legacy.customSites, never discarded.
            var parked = sitesRaw?.let {
                SettingsJson.parkCustomSites(it, JSONArray(accepted.getValue("customSites")), accepted["legacy"])
            }
            if (parked != null) {
                if (storable(parked.legacy)) {
                    notCarried.add("legacy.customSites")
                } else {
                    // Nowhere to keep them: the device's own list stays as it is.
                    accepted.remove("customSites")
                    notCarried.add("customSites"); skipped++
                    parked = null
                }
            }
            // Custom alternatives past the engine's cap are kept under legacy too.
            var parkedLegacy = parked?.legacy
            var parkedAlternatives = 0
            alternativesRaw?.takeIf { it.length() > CrossPlatformImport.MAX_CUSTOM_ALTERNATIVES }?.let {
                val next = SettingsJson.parkAlternatives(it, parkedLegacy ?: accepted["legacy"])
                if (storable(next)) {
                    parkedLegacy = next
                    parkedAlternatives = next?.let { text -> JSONObject(text).optJSONArray("customAlternatives")?.length() } ?: 0
                    notCarried.add("legacy.customAlternatives")
                } else {
                    accepted.remove("customAlternatives")
                    notCarried.add("customAlternatives"); skipped++
                }
            }
            // The extension's structured schedule is the truth when the file has one: its flat
            // trio is only a projection and is the defaults for a schedule it cannot express.
            scheduleChecked?.let { sched ->
                val flat = CrossPlatformImport.scheduleToFlat(sched.optString("mode", ""), scheduleWindows(sched))
                listOf("scheduleEnabled", "scheduleStart", "scheduleEnd").forEach { accepted.remove(it) }
                if (flat.carried) {
                    accepted["scheduleEnabled"] = encodeForStore(flat.enabled, false)
                    flat.start?.let { accepted["scheduleStart"] = encodeForStore(it, false) }
                    flat.end?.let { accepted["scheduleEnd"] = encodeForStore(it, false) }
                } else {
                    // Cannot be a single daily window: blocking all day is the only choice that never blocks less.
                    forced["scheduleEnabled"] = encodeForStore(false, false)
                    notCarried.add("schedule"); skipped++
                }
            }
            val themeObj = themeRaw
            if (themeObj != null && themeObj.length() > 0 && !accepted.containsKey("themeColors")) {
                val mapped = CrossPlatformImport.themeColors(
                    themeObj.opt("bg") as? String, themeObj.opt("panel") as? String,
                    themeObj.opt("text") as? String, themeObj.opt("accent") as? String,
                    (themeObj.opt("radius") as? Number)?.toDouble()
                )
                val checked = mapped?.let { m -> SettingsSchema.sanitize("themeColors", JSONObject(m)) }
                if (checked != null) accepted["themeColors"] = encodeForStore(checked, false)
                else { notCarried.add("theme"); skipped++ }
            }
            require(accepted.isNotEmpty()) { "no valid settings" }
            ImportPlan(accepted, skipped, notCarried.toList(), forced, parked, parkedLegacy, parkedAlternatives)
        }

        result.onSuccess { plan ->
            val accepted = plan.accepted
            val count = accepted.size
            // `legacy` made only of parked entries is written but is not one of the file's settings.
            val writes = plan.parkedLegacy?.let { accepted + ("legacy" to it) } ?: accepted
            val skippedNote = if (plan.skipped > 0)
                resources.getQuantityString(R.plurals.import_dialog_skipped_note, plan.skipped, plan.skipped) else ""
            importDialog?.setOnDismissListener(null)
            importDialog?.dismiss()
            importDialog = AlertDialog.Builder(this)
                .setOnDismissListener { importInFlight.set(false) }
                // Back or an outside tap cancels without pressing a button: the page still
                // needs a terminal result. Buttons and dismiss() do not call this.
                .setOnCancelListener { reportResult("importSettings", false, "cancelled") }
                .setTitle(R.string.import_dialog_title)
                .setMessage(resources.getQuantityString(R.plurals.import_dialog_message, count, count) + skippedNote)
                .setPositiveButton(R.string.import_dialog_confirm) { _, _ ->
                    val prefs = getSharedPreferences("fitshield", Context.MODE_PRIVATE)
                    // Refused before anything is edited: our own backup must stay restorable.
                    if (SettingsJson.restoreTooLarge(
                            prefs.all, writes, plan.forced,
                            BackupExport.versionName(this), System.currentTimeMillis()
                        )
                    ) {
                        reportResult("importSettings", false, "too_large_after_merge", message = getString(R.string.import_failed, getString(R.string.import_reason_too_large)))
                        return@setPositiveButton
                    }
                    val editor = prefs.edit()
                    // The limit and cooldown take the same tighten-now / loosen-at-midnight
                    // rule as the settings page: a looser imported value is held.
                    val limitKeysSeen = accepted.keys.any { it in PassLimitChange.LIMIT_KEYS }
                    if (limitKeysSeen) {
                        PassLimitChange.apply(prefs, editor, accepted[PassLimitChange.KEY_LIMIT], accepted[PassLimitChange.KEY_COOLDOWN], System.currentTimeMillis())
                    }
                    writes.forEach { (k, v) ->
                        if (k in PassLimitChange.LIMIT_KEYS) return@forEach
                        if (k != "legacy") editor.putString(k, v)
                        // `legacy` holds preserved data: the file adds to it, never replaces it.
                        else SettingsJson.mergeLegacy(runCatching { prefs.getString(k, null) }, v)
                            ?.let { editor.putString(k, it) }
                    }
                    plan.forced.forEach { (k, v) -> editor.putString(k, v) }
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
                    reportResult(
                        "importSettings", true, null, count = count, message = null, notCarried = plan.notCarried,
                        parkedCustomSites = plan.parked?.count ?: 0, parkedOverLimit = plan.parked?.overLimit == true,
                        parkedCustomAlternatives = plan.parkedAlternatives
                    )
                    webView.reload()
                }
                .setNegativeButton(R.string.import_dialog_cancel) { _, _ -> reportResult("importSettings", false, "cancelled") }
                .show()
        }.onFailure { reportImportFailure(it) }
    }

    private fun reportImportFailure(it: Throwable) {
        importInFlight.set(false)
        // Class name only: org.json messages quote the file's text, which must never reach logcat.
        Log.w("FitShieldWeb", "Import failed" + " " + it.javaClass.simpleName)
        run {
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

    private class ImportPlan(
        val accepted: Map<String, String>, val skipped: Int,
        val notCarried: List<String> = emptyList(), val forced: Map<String, String> = emptyMap(),
        val parked: SettingsJson.ParkedSites? = null, val parkedLegacy: String? = null,
        val parkedAlternatives: Int = 0
    )

    /** The window objects of a validated structured schedule, as plain values for [CrossPlatformImport]. */
    private fun scheduleWindows(sched: JSONObject): List<CrossPlatformImport.Window?> {
        val arr = sched.optJSONArray("windows") ?: return emptyList()
        return (0 until arr.length()).map { i ->
            val w = arr.optJSONObject(i) ?: return@map null
            val d = w.optJSONArray("days")
            val days = d?.let { a -> (0 until a.length()).mapNotNull { j -> (a.opt(j) as? Number)?.toDouble()?.takeIf { it == Math.floor(it) }?.toInt() } }
            CrossPlatformImport.Window(days, w.opt("start") as? String, w.opt("end") as? String)
        }
    }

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
        private const val HELD_BACKUP_MS = 10 * 60 * 1000L
        private const val STATE_EXPORT_ENCRYPTED = "exportEncrypted"
        private const val MAX_ENCRYPTED_IMPORT_BYTES = BackupSizes.MAX_ENCRYPTED_IMPORT_BYTES
        private fun importByteCap(encrypted: Boolean): Int = BackupSizes.importByteCap(encrypted)
        private const val MAX_IMPORT_KEYS = 500
        private const val IMPORT_MAX_SCHEMA = 2                 // matches extension/backup.js SCHEMA_VERSION
        private val IMPORT_KEY_PATTERN = Regex("^[A-Za-z][A-Za-z0-9_]{0,63}$")
        private val IMPORT_EXCLUDED_KEYS = SettingsJson.DEVICE_LOCAL_KEYS
    }
}
