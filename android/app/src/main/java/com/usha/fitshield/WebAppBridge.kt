package com.usha.fitshield

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.webkit.JavascriptInterface
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native bridge exposed to the WebView as `Android`. android-shim.js builds the
 * platform-agnostic `fitshield.*` API on top of these synchronous methods.
 *
 * - storage*  -> SharedPreferences ("fitshield"), the SAME store the app-blocking
 *   service reads its settings from.
 * - accessibility*, overlay*, notification*, battery*, keepAlive* -> state and
 *   deep links for the app-blocking permissions and the opt-in keep-alive.
 *
 * RESULT CONTRACT (for the web layer; old callers that ignore it keep working)
 *
 * Every ACTION method (storageSet/Remove/Clear, the open...Settings deep links,
 * setKeepAlive, openUrl, recordAccessibilityConsent, clearAccessibilityConsent,
 * exportSettings, importSettings) used to return nothing and swallow errors, so a
 * failure was indistinguishable from success. They now:
 *
 *  1. RETURN a JSON string, `{"action":"...","ok":true}` or
 *     `{"action":"...","ok":false,"reason":"<code>"}` (plus `"count"` for import).
 *     `ok:true` from an open-settings, export or import method means "started"; the final
 *     outcome of anything asynchronous arrives as the event below.
 *  2. Dispatch a DOM event on `window`: `fitshield:native-result`, with the same
 *     object as `event.detail`. Fired for every failure, and for the final outcome
 *     of export and import (success, cancelled or failed). Wire it with
 *     `window.addEventListener('fitshield:native-result', e => ...e.detail)`.
 *  3. Show a native toast (string resources) for failures, so the user is told even
 *     while nothing listens. `reason` is `cancelled` when the user backed out; that
 *     is not an error and shows no toast.
 *  4. Keep the latest one readable via [lastResult] (JSON, or "" before any).
 *
 * Reason codes: consent_required, no_activity, cannot_open, blocked_url,
 * protected_key, save_failed, write_failed, no_handler, cancelled, too_large,
 * newer_format, no_settings, invalid_backup. Codes are fixed words; no backup
 * content, key values or paths ever appear in a result, toast or log.
 *
 * READ-ONLY HELP QUERIES (no permission, no result event)
 *
 *  - `sdkInt(): Int` is Build.VERSION.SDK_INT. Android 13 (33) and later put the
 *    "Restricted setting" gate on sideloaded apps' accessibility access.
 *  - `installedFromPlayStore(): Boolean` is true when this app's installer is
 *    com.android.vending (Play); false for sideloads and on any error.
 *
 * COUNTERS: storageSet / storageSetChecked refuse the native-owned counter keys
 * (blockedVisits, blockedByApp, stats, blockedByDomain/Category/Country) with
 * `protected_key`, because a page read-modify-write would overwrite increments the
 * block screen made meanwhile. No page code writes them; storageRemove / storageClear
 * (resets) are unaffected. See [StatsStore].
 *
 * Export first offers the Storage Access Framework save dialog (CREATE_DOCUMENT,
 * fitshield-settings.json) and falls back to the share sheet only when the device
 * has no document provider. Neither needs a permission.
 */
class WebAppBridge(host: AppCompatActivity) {

    // Weak: the WebView (and with it this bridge) can briefly outlive the Activity.
    // A strong reference would pin a destroyed Activity; once it is gone the
    // methods that need it simply do nothing.
    private val hostRef = java.lang.ref.WeakReference(host)
    private val activity: AppCompatActivity? get() = hostRef.get()

    private val context: Context = host.applicationContext
    private val prefs = context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)

    /**
     * The SAME loader the AccessibilityService uses, parsed once for this bridge.
     *
     * Both `appPackageCount()` and `blockableApps()` used to re-read and re-parse
     * `android-packages.json` themselves, and `appPackageCount()` read the asset's
     * `counts.packages` field rather than the map. So a malformed asset — the case
     * [PackageBlocklist.fromAssets] deliberately absorbs — could leave the dashboard
     * announcing "1511 apps can be blocked" while the matcher held zero and nothing
     * could be blocked at all. Reading the count off the matcher makes it impossible
     * for the number on screen to disagree with the number in effect, which is what
     * lets app.js treat 0 as the honest signal that the dataset did not load.
     */
    private val packages: PackageBlocklist get() = PackageBlocklist.shared(context)

    // ---- storage (backs fitshield.storage) ----------------------------------

    @JavascriptInterface
    fun storageGet(key: String): String? {
        if (key in PassLimitChange.LIMIT_KEYS || key == PassLimitChange.KEY_PENDING) {
            runCatching { PassLimitChange.effective(prefs, System.currentTimeMillis()) }
        }
        return prefs.getString(key, null)
    }

    /**
     * Every key in [keysJson] in ONE bridge hop.
     *
     * A `@JavascriptInterface` call is a synchronous JS→native crossing, and
     * [storageGet] costs one of them per key: `renderAppBlocking` needed 9 and
     * `stats.get()` needed 5 — the second of those on the dashboard's 2s status
     * poll. Nothing about this is expensive on the Kotlin side: [prefs] is already
     * an in-memory map (SharedPreferences loads the whole file once), so the only
     * cost being paid per key was the crossing itself.
     *
     * The answer is a JSON object of key -> the SAME raw stored string
     * [storageGet] returns, which keeps the shim's parsing identical. A key this
     * store does not hold is simply LEFT OUT, so a missing key reads as absent —
     * byte-for-byte the behaviour of `storageGet` returning null for it.
     *
     * Each key is read inside its own `runCatching`, so a preference holding a
     * non-String (which makes `getString` throw) costs only itself. Reading them
     * one at a time already had that isolation, because a throwing
     * `@JavascriptInterface` method returns undefined for that call alone, and
     * losing it here would have been a regression dressed as an optimisation.
     *
     * @param keysJson a JSON array of preference key names
     */
    @JavascriptInterface
    fun storageGetMany(keysJson: String): String {
        val keys = runCatching { JSONArray(keysJson) }.getOrNull() ?: JSONArray()
        val out = JSONObject()
        // A pending limit change that has come due lands before the settings are read.
        runCatching { PassLimitChange.effective(prefs, System.currentTimeMillis()) }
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
        // The consent record is written only by recordAccessibilityConsent().
        if (isPageProtected(key, value)) return report("storageSet", false, "protected_key")
        if (key in PassLimitChange.LIMIT_KEYS) {
            // Tighten now, loosen at the next local midnight (PassLimitChange).
            return runCatching {
                StatsStore.withWrite(false) {
                    val editor = prefs.edit()
                    val applied = PassLimitChange.apply(
                        prefs, editor,
                        if (key == PassLimitChange.KEY_LIMIT) value else null,
                        if (key == PassLimitChange.KEY_COOLDOWN) value else null,
                        System.currentTimeMillis()
                    )
                    if (applied) editor.apply()
                    applied
                }
            }.fold({ if (it) ok("storageSet") else report("storageSet", false, "invalid_value") }, { report("storageSet", false, "save_failed") })
        }
        return runCatching { StatsStore.withWrite(false) { prefs.edit().putString(key, value).apply() } }
            .fold({ ok("storageSet") }, { report("storageSet", false, "save_failed") })
    }

    /**
     * Like [storageSet] but waits for the write to reach disk and says so. A full
     * disk makes `apply()` fail in the background where nothing can see it; use
     * this for a write the user must be able to trust (a backup restore, a reset).
     */
    @JavascriptInterface
    fun storageSetChecked(key: String, value: String): String {
        if (isPageProtected(key, value)) return report("storageSetChecked", false, "protected_key")
        if (key in PassLimitChange.LIMIT_KEYS) {
            val limited = runCatching {
                StatsStore.withWrite(false) {
                    val editor = prefs.edit()
                    val applied = PassLimitChange.apply(
                        prefs, editor,
                        if (key == PassLimitChange.KEY_LIMIT) value else null,
                        if (key == PassLimitChange.KEY_COOLDOWN) value else null,
                        System.currentTimeMillis()
                    )
                    applied && editor.commit()
                }
            }.getOrDefault(false)
            return if (limited) ok("storageSetChecked") else report("storageSetChecked", false, "save_failed")
        }
        val written = runCatching { StatsStore.withWrite(false) { prefs.edit().putString(key, value).commit() } }.getOrDefault(false)
        return if (written) ok("storageSetChecked") else report("storageSetChecked", false, "save_failed")
    }

    @JavascriptInterface
    fun storageRemove(key: String): String {
        // ...and withdrawn only by clearAccessibilityConsent().
        if (key == ACCESSIBILITY_CONSENT_KEY) return report("storageRemove", false, "protected_key")
        // ...and today's unlock record is erased only by uninstalling, so no reset
        // is a way past the daily unlock limit.
        if (key == AppBlockPolicy.KEY_UNLOCK_LEDGER) return report("storageRemove", false, "protected_key")
        // A held pending limit change must not outlive a reset of the limit it would change.
        val dropPending = key in PassLimitChange.LIMIT_KEYS
        return runCatching { StatsStore.withWrite(StatsStore.isCounterKey(key)) {
            val e = prefs.edit().remove(key)
            if (dropPending) e.remove(PassLimitChange.KEY_PENDING)
            e.apply()
        } }
            .fold({ ok("storageRemove") }, { report("storageRemove", false, "save_failed") })
    }

    @JavascriptInterface
    fun storageClear(): String {
        // "Factory reset" erases settings, custom sites and stats. The accessibility
        // consent is none of those: it records what the user agreed to on this
        // device, and the system-level service stays enabled regardless, so wiping
        // it would only send an existing user back through the disclosure for no
        // reason. Withdrawing it is the explicit clearAccessibilityConsent().
        val consent = runCatching { prefs.getString(ACCESSIBILITY_CONSENT_KEY, null) }.getOrNull()
        // The unlock ledger survives for the same reason the limit exists: a reset
        // must not be a one-tap way past the daily unlock limit.
        val ledger = runCatching { prefs.getString(AppBlockPolicy.KEY_UNLOCK_LEDGER, null) }.getOrNull()
        val editor = prefs.edit().clear()
        if (consent != null) editor.putString(ACCESSIBILITY_CONSENT_KEY, consent)
        if (ledger != null) editor.putString(AppBlockPolicy.KEY_UNLOCK_LEDGER, ledger)
        // commit(): a reset that did not reach disk must say so, not look done.
        val written = runCatching { StatsStore.withWrite(true) { editor.commit() } }.getOrDefault(false)
        // keepAliveEnabled was just erased, so the service must not outlive its switch.
        if (written) runCatching { AppBlockKeepAliveService.stop(context) }
        return if (written) ok("storageClear") else report("storageClear", false, "save_failed")
    }

    @JavascriptInterface
    fun storageKeys(): String = JSONArray(prefs.all.keys.toList()).toString()

    // ---- runtime / i18n ------------------------------------------------------

    @JavascriptInterface
    fun getVersion(): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
            .getOrDefault("") ?: ""

    @JavascriptInterface
    fun getUiLanguage(): String {
        val tag = context.resources.configuration.locales[0].toLanguageTag()
        return tag.replace('-', '_')
    }

    /** The device's Android API level (Build.VERSION.SDK_INT). Read-only. */
    @JavascriptInterface
    fun sdkInt(): Int = android.os.Build.VERSION.SDK_INT

    /** True when Google Play installed this app. Read-only; false on any error. */
    @JavascriptInterface
    fun installedFromPlayStore(): Boolean = runCatching {
        val pkg = context.packageName
        val installer = if (android.os.Build.VERSION.SDK_INT >= 30) {
            context.packageManager.getInstallSourceInfo(pkg).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getInstallerPackageName(pkg)
        }
        installer == "com.android.vending"
    }.getOrDefault(false)

    // ---- app blocking (accessibility) ---------------------------------------

    /** True when the FitShield app-blocking AccessibilityService is enabled. */
    @JavascriptInterface
    fun accessibilityEnabled(): Boolean {
        return runCatching {
            // The global accessibility master switch must be on, and our service must
            // appear in the list as exactly this component (a substring match would
            // also accept another package that merely contains our name).
            if (Settings.Secure.getInt(context.contentResolver, Settings.Secure.ACCESSIBILITY_ENABLED, 0) != 1) {
                return false
            }
            val flat = Settings.Secure.getString(
                context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            ) ?: return false
            val ours = android.content.ComponentName(context, FitShieldAccessibilityService::class.java)
            flat.split(':').any { android.content.ComponentName.unflattenFromString(it.trim()) == ours }
        }.getOrDefault(false)
    }

    /**
     * Open the system Accessibility settings so the user can enable the service.
     *
     * Guarded by [recordAccessibilityConsent]. Google's prominent-disclosure rules
     * for an AccessibilityService require the disclosure to appear in the app
     * itself, before the request, and to be accepted by an affirmative action —
     * not a dialog the user can swipe away, and not a line in a privacy policy.
     * This screen used to open the moment the button was tapped, with the
     * explanation sitting elsewhere on the page, which satisfies none of that.
     *
     * The gate lives here rather than only in the WebView so that a UI change can
     * never route around it: without a recorded consent this does nothing.
     */
    @JavascriptInterface
    fun openAccessibilitySettings(): String {
        if (!accessibilityConsentGiven()) return report("openAccessibilitySettings", false, "consent_required")
        return launch("openAccessibilitySettings",
            { Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS) })
    }

    /** True once the user has accepted the in-app disclosure. */
    @JavascriptInterface
    fun accessibilityConsentGiven(): Boolean =
        prefs.getString(ACCESSIBILITY_CONSENT_KEY, null)?.trim()?.trim('"').isNullOrEmpty().not()

    /**
     * Record the user's affirmative acceptance of the accessibility disclosure.
     * Stored as the ISO timestamp of the acceptance so it is auditable rather
     * than a bare boolean somebody could have flipped by accident.
     */
    @JavascriptInterface
    fun recordAccessibilityConsent(): String {
        val written = runCatching {
            prefs.edit()
                .putString(ACCESSIBILITY_CONSENT_KEY, "\"${java.time.Instant.now()}\"")
                .commit()
        }.getOrDefault(false)
        return if (written) ok("recordAccessibilityConsent")
        else report("recordAccessibilityConsent", false, "save_failed")
    }

    /** Withdraw it, so the disclosure is shown again next time. */
    @JavascriptInterface
    fun clearAccessibilityConsent(): String {
        val written = runCatching { prefs.edit().remove(ACCESSIBILITY_CONSENT_KEY).commit() }.getOrDefault(false)
        return if (written) ok("clearAccessibilityConsent")
        else report("clearAccessibilityConsent", false, "save_failed")
    }

    /**
     * True when this app may actually post notifications.
     *
     * POST_NOTIFICATIONS is a runtime grant on Android 13+; without it the
     * keep-alive foreground notice is not shown, so the dashboard reports it.
     */
    @JavascriptInterface
    fun notificationsEnabled(): Boolean = runCatching {
        androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled()
    }.getOrDefault(true)

    /** Open this app's notification settings. */
    @JavascriptInterface
    fun openNotificationSettings(): String = launch("openNotificationSettings",
        {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        },
        { Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")) })

    /** True when "display over other apps" is granted (makes the block screen
     *  launch reliably over a blocked app). Optional; blocking works without it. */
    @JavascriptInterface
    fun overlayEnabled(): Boolean = runCatching { Settings.canDrawOverlays(context) }.getOrDefault(false)

    /** Open the "display over other apps" permission screen for this app. */
    @JavascriptInterface
    fun openOverlaySettings(): String = launch("openOverlaySettings",
        { Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}")) },
        // Fallback: some OEMs reject the package-scoped intent; open the list.
        { Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION) })

    /** Number of Android app packages FitShield can block (from the generated set). */
    @JavascriptInterface
    fun appPackageCount(): Int = packages.size

    /** The distinct blockable brands (for per-app toggles): [{brandId, displayName, category}]. */
    @JavascriptInterface
    fun blockableApps(): String = runCatching {
        val seen = HashSet<String>()
        val out = JSONArray()
        packages.brands().forEach { brand ->
            if (brand.brandId.isEmpty() || !seen.add(brand.brandId)) return@forEach
            out.put(JSONObject()
                .put("brandId", brand.brandId)
                .put("displayName", brand.displayName)
                .put("category", brand.category))
        }
        out.toString()
    }.getOrDefault("[]")

    // ---- optional "background protection" keep-alive (opt-in, off by default) --

    /** True when the opt-in background keep-alive service is enabled. */
    @JavascriptInterface
    fun keepAliveEnabled(): Boolean = prefs.getString("keepAliveEnabled", null)?.trim('"') == "true"

    /** Enable/disable the background keep-alive foreground service and persist it. */
    @JavascriptInterface
    fun setKeepAlive(on: Boolean): String {
        val written = runCatching { prefs.edit().putString("keepAliveEnabled", on.toString()).commit() }
            .getOrDefault(false)
        if (!written) return report("setKeepAlive", false, "save_failed")
        val host = activity ?: return report("setKeepAlive", false, "no_activity")
        host.runOnUiThread {
            // The keep-alive is the one thing that posts a notification, so this
            // is where Android 13+ is asked for permission to show it.
            if (on) (host as? MainActivity)?.requestNotificationPermission()
            // The preference is saved either way; only the service start can fail
            // (e.g. background-start limits), and the page is told when it does.
            runCatching {
                if (on) AppBlockKeepAliveService.start(context) else AppBlockKeepAliveService.stop(context)
            }.onFailure { report("setKeepAlive", false, "cannot_open") }
        }
        return ok("setKeepAlive")
    }

    /** True when the user has exempted FitShield from battery optimization.
     *  Read-only; needs no permission. */
    @JavascriptInterface
    fun batteryUnrestricted(): Boolean = runCatching {
        val pm = context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        pm.isIgnoringBatteryOptimizations(context.packageName)
    }.getOrDefault(false)

    /** Open the battery-optimization settings so the user can set FitShield to
     *  unrestricted. Uses the permission-free settings list (never the one-tap
     *  ACTION_REQUEST_… dialog, which would require an extra permission). */
    @JavascriptInterface
    fun openBatterySettings(): String = launch("openBatterySettings",
        { Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS) },
        { Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")) })

    @JavascriptInterface
    fun openUrl(url: String): String {
        // Only https links with a host are opened; anything else from the web layer is refused.
        val parsed = runCatching { Uri.parse(url) }.getOrNull()
        if (parsed == null || !WebViewSecurity.isOpenableExternally(parsed)) return report("openUrl", false, "blocked_url")
        val host = activity ?: return report("openUrl", false, "no_activity")
        host.runOnUiThread {
            if (!WebViewSecurity.openHttps(host, parsed)) report("openUrl", false, "cannot_open")
        }
        return ok("openUrl")
    }

    /** Export all local settings + stats as a JSON backup. Offers the system
     *  "save as" dialog (Storage Access Framework) so the user gets a real file,
     *  falling back to the share sheet when no document provider exists. The
     *  final outcome (saved / shared / cancelled / failed) arrives as a
     *  `fitshield:native-result` event. Permission-free; nothing is uploaded. */
    @JavascriptInterface
    fun exportSettings(): String {
        val host = activity as? MainActivity ?: return report("exportSettings", false, "no_activity")
        host.runOnUiThread { host.requestExportSettings() }
        return ok("exportSettings")
    }

    // ---- FossFit workout support ----------------------------------------------
    //
    // Every method validates its inputs (WorkoutRules) and acts only while the WebView
    // shows a bundled page (MainActivity.ifAppOrigin; WebViewSecurity pins navigation
    // and blocks foreign sub-resources). Failures use the standard result contract.

    /** Keep the screen on while a workout is in progress; false releases it. */
    @JavascriptInterface
    fun setWorkoutActive(active: Boolean): String {
        val host = activity as? MainActivity ?: return report("setWorkoutActive", false, "no_activity")
        host.setWorkoutActive(active)
        return ok("setWorkoutActive")
    }

    /** Localised notification text for the next rest alert (control characters dropped, capped). */
    @JavascriptInterface
    fun setWorkoutRestText(title: String?, text: String?): String {
        val host = activity as? MainActivity ?: return report("setWorkoutRestText", false, "no_activity")
        host.setWorkoutRestText(title ?: "", text ?: "")
        return ok("setWorkoutRestText")
    }

    /**
     * Notify when the rest ends while the app is backgrounded. 0 cancels. A time in the
     * past or more than 1 hour ahead is rejected (reason `invalid_time`). INEXACT alarm
     * (no SCHEDULE_EXACT_ALARM): delivery can be minutes late under Doze.
     */
    @JavascriptInterface
    fun setWorkoutRest(endsAtEpochMs: Long): String {
        val host = activity as? MainActivity ?: return report("setWorkoutRest", false, "no_activity")
        return if (host.setWorkoutRest(endsAtEpochMs)) ok("setWorkoutRest")
        else report("setWorkoutRest", false, "invalid_time")
    }

    /**
     * Save [text] as a file the user names/places (system Save dialog, no permission).
     * Reasons: invalid_name, invalid_mime, too_large, busy; the final outcome arrives as
     * a `fitshield:native-result` event (ok, cancelled, write_failed, no_handler).
     */
    @JavascriptInterface
    fun saveTextFile(name: String?, mime: String?, text: String?): String {
        val host = activity as? MainActivity ?: return report("saveTextFile", false, "no_activity")
        if (!WorkoutRules.isAllowedMime(mime)) return report("saveTextFile", false, "invalid_mime")
        if (!WorkoutRules.isValidFileName(name, mime)) return report("saveTextFile", false, "invalid_name")
        if (!WorkoutRules.isWithinSaveLimit(text)) return report("saveTextFile", false, "too_large")
        return if (host.requestSaveTextFile(name!!, mime!!, text!!)) ok("saveTextFile")
        else report("saveTextFile", false, "busy")
    }

    /** Import a JSON backup via the system document picker. The Activity handles
     *  the picker result, validates it, asks the user to confirm, merges the user settings into
     *  SharedPreferences, and reloads the UI.
     *  Permission-free (Storage Access Framework): no storage permission needed. */
    @JavascriptInterface
    fun importSettings(): String {
        val host = activity as? MainActivity ?: return report("importSettings", false, "no_activity")
        host.runOnUiThread { host.requestImportSettings() }
        return ok("importSettings")
    }

    /** The page calls this once its `fitshield:native-result` listener is registered.
     *  From then until the next page load, failures are shown by the page and the
     *  native toast is suppressed. Never calling it keeps the native toasts. */
    @JavascriptInterface
    fun resultListenerReady() {
        (activity as? MainActivity)?.pageHandlesResults = true
    }

    /** The most recent action result as JSON, or "" if none happened yet. */
    @JavascriptInterface
    fun lastResult(): String = lastResultJson

    // ---- result plumbing ------------------------------------------------------

    private fun ok(action: String): String = JSONObject().put("action", action).put("ok", true).toString()

    /** Record, announce (event + toast) and return a failure result. */
    private fun report(action: String, ok: Boolean, reason: String): String =
        (activity as? MainActivity)?.let { it.reportResult(action, ok, reason) }
            ?: resultJson(action, ok, reason, null).also { lastResultJson = it }

    /**
     * Start the first of [intents] that the device can handle, on the UI thread.
     * Returns immediately; if every candidate fails (or the Activity is gone) the
     * failure is reported through the event and a toast.
     */
    private fun launch(action: String, vararg intents: () -> Intent): String {
        val host = activity ?: return report(action, false, "no_activity")
        host.runOnUiThread {
            val started = intents.any { make ->
                runCatching { host.startActivity(make().addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.isSuccess
            }
            if (!started) report(action, false, "cannot_open")
        }
        return ok(action)
    }

    companion object {
        /** ISO timestamp of the user's acceptance of the accessibility disclosure. */
        const val ACCESSIBILITY_CONSENT_KEY = "accessibilityDisclosureAcceptedAt"

        private const val MAX_PAGE_KEY = 200
        private const val MAX_PAGE_VALUE = 2 * 1024 * 1024

        /**
         * Keys and values a page may never write: the consent record, the native
         * counters, the active unlocks and keep-alive switch (native-owned; the page
         * has dedicated methods or no write at all), plus an empty/oversize key or an
         * oversize value. Removal (reset) is separate and stays allowed.
         */
        internal fun isPageProtected(key: String, value: String): Boolean =
            key.isEmpty() || key.length > MAX_PAGE_KEY || value.length > MAX_PAGE_VALUE ||
                key == ACCESSIBILITY_CONSENT_KEY || key == "appUnlocks" || key == AppBlockPolicy.KEY_UNLOCK_ANCHORS || key == AppBlockPolicy.KEY_UNLOCK_LEDGER || key == PassLimitChange.KEY_PENDING || key == "keepAliveEnabled" ||
                StatsStore.isCounterKey(key)

        @Volatile
        internal var lastResultJson: String = ""

        /** The one JSON shape every result takes; see the contract above. */
        internal fun resultJson(action: String, ok: Boolean, reason: String?, count: Int?, notCarried: List<String> = emptyList()): String =
            JSONObject().put("action", action).put("ok", ok).apply {
                if (reason != null) put("reason", reason)
                if (count != null) put("count", count)
                // Settings from the other platform that this device could not carry exactly.
                if (notCarried.isNotEmpty()) put("notCarried", org.json.JSONArray(notCarried))
            }.toString()
    }
}
