package com.usha.fitshield

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import androidx.activity.OnBackPressedCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

/**
 * The native FitShield intervention screen, shown by [FitShieldAccessibilityService]
 * when a blocked food-delivery / fast-food app is opened. It hosts the SAME web
 * UI stack as the rest of the app (glass design system, i18n, currency, recipes,
 * ambient background) via a WebView, so it mirrors the browser extension's block
 * page. The block-specific bridge is exposed as `AndroidBlock`.
 */
class BlockActivity : AppCompatActivity() {

    private lateinit var webView: WebView

    // One block event grants at most one unlock (see UnlockLatch). Survives
    // recreation through onSaveInstanceState, reopens in onNewIntent.
    private val unlockLatch = UnlockLatch()

    @Volatile private var brandId: String = ""
    @Volatile private var displayName: String = ""
    @Volatile private var category: String = ""
    @Volatile private var packageId: String = ""
    // Curated food metadata (see PackageBlocklist.Brand). Distinct from `category`,
    // which is the coarse app grouping the Settings pills switch on.
    @Volatile private var foodCategory: String = ""
    @Volatile private var foodType: String = ""
    @Volatile private var specialties: List<String> = emptyList()

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        WindowInsetsSupport.updateBarContrast(this)   // uiMode is handled here, not by recreation
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Edge-to-edge: draw the block screen's gradient behind the status/nav
        // bars and make both transparent (One UI weather style). Content clears
        // the bars via container padding (WindowInsetsSupport).
        readExtras(intent)
        unlockLatch.restore(savedInstanceState?.getString(STATE_UNLOCK_RESULT))

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        webView = WebView(this)
        webView.setBackgroundColor(Color.TRANSPARENT)   // the themed window background shows through
        WindowInsetsSupport.install(this, webView)
        WebViewSecurity.harden(webView)
        webView.webViewClient = WebViewSecurity.client(this, assetLoader)
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) Log.d("FitShieldWeb", "${m.messageLevel()} ${m.message()} @${m.sourceId()}:${m.lineNumber()}")
                return true
            }
        }
        // The block screen gets only the reduced bridge it needs (see BlockPageBridge),
        // never the dashboard's WebAppBridge.
        webView.addJavascriptInterface(BlockPageBridge(this), "Android")
        webView.addJavascriptInterface(BlockBridge(), "AndroidBlock")

        // Back = "Not now": leave to the launcher, never back into the blocked app.
        // A dispatcher callback (not the deprecated onBackPressed) so it still runs
        // under predictive back on targetSdk 36 (manifest: enableOnBackInvokedCallback).
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = goHome()
        })

        // The interruption happened the moment this screen appeared. Recording it
        // here rather than on the way out is the difference between a counter
        // that means "ordering pages interrupted" — which is what the tile now
        // says — and one that quietly means "times you gave up", which is what it
        // used to be: it incremented only inside the skip path, so tapping
        // "Open anyway" erased the interruption from the user's own record, in
        // the flattering direction.
        //
        // Only for a genuinely NEW instance. Rotation and the other common
        // configuration changes are handled in place (manifest configChanges), but
        // the system can still destroy and recreate this activity (for example
        // after process death), and counting in onCreate unconditionally would
        // score one pause twice. A non-null savedInstanceState is the system
        // telling us this is a recreation of a pause already counted.
        if (savedInstanceState == null) recordInterruption()

        webView.loadUrl(WebViewSecurity.BLOCK_URL)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        unlockLatch.snapshot()?.let { outState.putString(STATE_UNLOCK_RESULT, it) }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) setIntent(intent)   // recreation must re-read the NEWEST intent, not the first
        readExtras(intent)
        unlockLatch.reset()   // a new app open is a new block event
        // A reused activity is still a fresh pause over a fresh app open, so the
        // once-only latch reopens with the new extras.
        recorded.set(false)
        leftRecorded.set(false)
        interruptionGeneration = StatsStore.generation
        recordInterruption()
        runCatching { webView.reload() }
    }

    private fun readExtras(intent: Intent?) {
        brandId = intent?.getStringExtra(EXTRA_BRAND_ID) ?: ""
        displayName = intent?.getStringExtra(EXTRA_DISPLAY_NAME) ?: ""
        category = intent?.getStringExtra(EXTRA_CATEGORY) ?: ""
        packageId = intent?.getStringExtra(EXTRA_PACKAGE_ID) ?: ""
        foodCategory = intent?.getStringExtra(EXTRA_FOOD_CATEGORY) ?: ""
        foodType = intent?.getStringExtra(EXTRA_FOOD_TYPE) ?: ""
        specialties = intent?.getStringArrayListExtra(EXTRA_SPECIALTIES)?.toList() ?: emptyList()
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        WebViewSecurity.destroy(webView, "Android", "AndroidBlock")
        super.onDestroy()
    }

    private fun goHome() {
        recordLeft()
        runCatching {
            startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        finish()
    }

    /**
     * Record that a blocked app open was interrupted, once per pause.
     *
     * Two things this deliberately does NOT do.
     *
     * It does not wait to see what the user chooses. The pause is the observed
     * event; whether they walk away or push through is a different question, and
     * this app has no counter for it. Counting only the walk-aways, which is what
     * the previous `recordSkip()` did, made the one number on the screen
     * under-report every time the user did the thing FitShield was trying to
     * interrupt.
     *
     * And it no longer adds an assumed per-meal calorie figure to
     * `caloriesAvoided`. No calorie was ever measured here — a pause is not a
     * meal, and a meal is not a number this app can see. Values already stored
     * are left untouched; the user's own "Reset statistics & estimates" is the
     * only thing that clears them.
     */
    // compareAndSet: once-only holds even if two callbacks race.
    private val recorded = java.util.concurrent.atomic.AtomicBoolean(false)
    // Generation seen when this pause began; a stats reset after it drops every
    // tick of this pause (interruption, left, continued, passesUsed).
    @Volatile private var interruptionGeneration = StatsStore.generation
    private fun recordInterruption() {
        if (!recorded.compareAndSet(false, true)) return
        val prefs = getSharedPreferences("fitshield", MODE_PRIVATE)
        val label = displayName.ifEmpty { brandId }
        StatsStore.recordInterruption(prefs, label, interruptionGeneration)
        StatsStore.recordHistory(prefs, listOf("interruptions"), interruptionGeneration)
    }

    // The user chose to walk away (Not now, or Back). Once per block screen.
    private val leftRecorded = java.util.concurrent.atomic.AtomicBoolean(false)
    private fun recordLeft() {
        if (!leftRecorded.compareAndSet(false, true)) return
        StatsStore.recordHistory(getSharedPreferences("fitshield", MODE_PRIVATE), listOf("left"), interruptionGeneration)
    }

    // ---- bridge exposed to block.js as `AndroidBlock` -----------------------

    inner class BlockBridge {
        /**
         * Everything block.js reads off `meta`. Every key here is consumed by
         * android/app/src/main/assets/web/block.js, and every `meta.*` block.js
         * reads is a key here — test/android-block.test.js asserts that contract
         * in both directions, because the two halves are in different languages
         * and nothing else can see across the bridge.
         *
         * It used to stop at `category` (the app grouping), so `meta.type` and
         * `meta.specialties` were `undefined` on every real device while the test
         * suite fed the selector blocklist entries and reported the fix working.
         */
        @JavascriptInterface
        fun getInfo(): String = JSONObject()
            .put("brandId", brandId)
            .put("displayName", displayName)
            .put("category", category)
            .put("foodCategory", foodCategory)
            .put("foodType", foodType)
            .put("specialties", org.json.JSONArray(specialties))
            .put("packageId", packageId)
            .put("unlockMinutes", AppBlockPolicy.unlockMinutes(this@BlockActivity))
            .put("timerSeconds", timerSeconds())
            .put("passesLeftToday", gateLeft())
            .put("nextPassAt", AppBlockPolicy.unlockGate(this@BlockActivity).nextAt)
            .toString()

        /**
         * "Open anyway": grant a temporary unlock and open the app. Answers with
         * JSON: {"ok":true,"passesLeftToday":n|null,"nextPassAt":ms}, or when the
         * opt-in daily limit or cooldown refuses it, {"ok":false,"reason":
         * "daily-limit"|"cooldown","resetsAt"|"availableAt":ms,...} and nothing is
         * unlocked or reopened, so the block screen stays up.
         */
        @JavascriptInterface
        fun unlock(minutes: Int): String {
            // Idempotent per block event: a double tap (or a retry) returns the
            // first grant's answer and spends no further pass or ledger entry.
            return unlockLatch.once({ JSONObject(it).optBoolean("ok", false) }) {
                val verdict = AppBlockPolicy.unlock(this@BlockActivity, brandId, minutes)
                val result = JSONObject()
                    .put("ok", verdict.ok)
                    .put("passesLeftToday", if (verdict.left < 0) JSONObject.NULL else verdict.left)
                    .put("nextPassAt", verdict.nextAt)
                if (!verdict.ok) {
                    result.put("reason", verdict.reason)
                    if (verdict.reason == "daily-limit") result.put("resetsAt", verdict.resetsAt)
                    else result.put("availableAt", verdict.availableAt)
                } else {
                    // Mirrors the extension: grantPass is the only writer of both
                    // counters, so a granted pass is one continued and one passesUsed.
                    val prefs = getSharedPreferences("fitshield", MODE_PRIVATE)
                    StatsStore.recordHistory(prefs, listOf("continued", "passesUsed"), interruptionGeneration)
                    runOnUiThread { reopenBlockedApp() }
                }
                result.toString()
            }
        }

        private fun reopenBlockedApp() {
            run {
                // The blocked app was sent to the background before this screen
                // was shown, so re-open it explicitly rather than relying on it
                // sitting behind us. The temporary unlock keeps the service from
                // immediately re-blocking it.
                val launch = runCatching { packageManager.getLaunchIntentForPackage(packageId) }.getOrNull()
                val reopened = launch != null && runCatching {
                    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    startActivity(launch)
                }.isSuccess
                // The unlock itself is saved; only the reopen failed, so say so
                // instead of closing this screen as though it had worked.
                if (!reopened) android.widget.Toast.makeText(
                    this@BlockActivity, R.string.block_reopen_failed, android.widget.Toast.LENGTH_LONG
                ).show()
                finish()
            }
        }

        /** "Not now": go to the home screen. */
        @JavascriptInterface
        fun leave() {
            runOnUiThread { goHome() }
        }

        /** Open the FitShield dashboard. */
        @JavascriptInterface
        fun openFitShield() {
            runOnUiThread {
                val opened = runCatching {
                    startActivity(Intent(this@BlockActivity, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }.isSuccess
                if (opened) finish()
                else android.widget.Toast.makeText(
                    this@BlockActivity, R.string.native_cannot_open, android.widget.Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    /** Unlocks left today, or null (JSON null) when no daily limit is set. */
    private fun gateLeft(): Any {
        val left = AppBlockPolicy.unlockGate(this).left
        return if (left < 0) JSONObject.NULL else left
    }

    private fun timerSeconds(): Int {
        val raw = getSharedPreferences("fitshield", MODE_PRIVATE)
            .getString("timerSeconds", null)?.trim('"')
        // Default 60s to match the extension's reflection timer and the value the
        // dashboard shows when the user hasn't customized it.
        //
        // The range is the PRODUCT's range: extension/fitshield-core.js clamps
        // this key to MIN_TIMER_SECONDS..MAX_TIMER_SECONDS = 10..900 and is the
        // source of truth for it. This said `coerceIn(0, 300)`, and the dashboard
        // input had a min and no max, so a user could set 600, watch it be
        // stored, reopen Settings and be shown 600 — and then get a 300-second
        // countdown, with nothing anywhere saying the number had been overruled.
        // A setting that is accepted, persisted and displayed but not honoured is
        // the same defect as a dead control.
        //
        // The floor moved from 0 to 10 with it. 0 was never reachable from any
        // FitShield UI (the dashboard has min="10", app.js clamps to 10, core
        // clamps to 10) and it meant "no pause at all", so honouring it would
        // have been a silent way to disable the one screen this Activity exists
        // to show. test/android-controls.test.js reads core's exported constants
        // and fails if this line, the dashboard clamp or the input's attributes
        // drift from them again.
        return (raw?.toDoubleOrNull()?.toInt() ?: 60).coerceIn(10, 900)
    }

    companion object {
        private const val STATE_UNLOCK_RESULT = "unlockResult"
        const val EXTRA_BRAND_ID = "brandId"
        const val EXTRA_DISPLAY_NAME = "displayName"
        const val EXTRA_CATEGORY = "category"
        const val EXTRA_PACKAGE_ID = "packageId"
        const val EXTRA_FOOD_CATEGORY = "foodCategory"
        const val EXTRA_FOOD_TYPE = "foodType"
        const val EXTRA_SPECIALTIES = "specialties"
    }
}
