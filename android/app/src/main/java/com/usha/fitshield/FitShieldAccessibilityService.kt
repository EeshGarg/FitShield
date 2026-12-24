package com.usha.fitshield

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityEvent

/**
 * App-blocking AccessibilityService. Detects when a blocked food-delivery /
 * fast-food app comes to the foreground and shows the FitShield [BlockActivity]
 * intervention — the native counterpart of the browser extension's block page.
 *
 * Privacy: it only reads the foreground package name from window-state-changed
 * events (see res/xml/accessibility_service_config.xml, canRetrieveWindowContent
 * = false). It never reads screen content, and NEVER logs the package name.
 *
 * It handles launching native apps only; FitShield does not filter network traffic.
 */
class FitShieldAccessibilityService : AccessibilityService() {

    private var matcher: PackageBlocklist? = null
    private val self by lazy { packageName }
    private val handler = Handler(Looper.getMainLooper())

    // Loop/duplication guards: don't re-launch the block screen for the same app
    // within the cooldown, and never react to our own windows.
    private var lastPkg: String? = null
    private var lastAt = 0L

    // The blocked app currently in the foreground that was let through (unlock or
    // outside the schedule). At most ONE pending re-check, for that app only.
    private var watched: PackageBlocklist.Brand? = null
    private val recheck = Runnable { recheckForeground() }

    private fun cancelRecheck() {
        handler.removeCallbacks(recheck)
        watched = null
    }

    private fun scheduleRecheck(brand: PackageBlocklist.Brand) {
        handler.removeCallbacks(recheck)
        val delay = runCatching { AppBlockPolicy.recheckDelayMs(this, brand) }.getOrNull()
        if (delay == null) { watched = null; return }
        watched = brand
        handler.postDelayed(recheck, delay)
    }

    private fun recheckForeground() {
        val brand = watched ?: return
        watched = null
        if (!AppBlockPolicy.isEnabled(this)) return
        // Screen off: nothing is on screen to block. Returning to the app fires a new event.
        val pm = getSystemService(POWER_SERVICE) as? android.os.PowerManager
        if (pm != null && !pm.isInteractive) return
        if (AppBlockPolicy.shouldBlock(this, brand)) {
            lastPkg = brand.packageId
            lastAt = SystemClock.uptimeMillis()
            intervene(brand)
        } else {
            scheduleRecheck(brand)   // not yet (clock step, cap): keep watching
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        matcher = PackageBlocklist.shared(this)
        // Consent: the in-app disclosure records WebAppBridge.ACCESSIBILITY_CONSENT_KEY
        // before it opens the system Accessibility screen, so a service that connects
        // with no record was enabled some other way (system settings directly, or a
        // device that predates the record). It is deliberately NOT switched off:
        // the user explicitly turned the service on in the system's own consent flow,
        // and disabling it would silently stop blocking for existing users. The
        // dashboard still shows the disclosure the next time they open it.
        val consented = getSharedPreferences("fitshield", MODE_PRIVATE)
            .getString(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, null)?.trim()?.trim('"').isNullOrEmpty().not()
        if (!consented) Log.w(TAG, "service connected without a recorded in-app disclosure")
        Log.i(TAG, "app-blocking active (${matcher?.size ?: 0} packages)")
    }

    override fun onUnbind(intent: Intent?): Boolean {
        cancelRecheck()
        handler.removeCallbacksAndMessages(null)   // a pending block screen must not outlive the service
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        cancelRecheck()
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString()
        // Pure, tested decision (see ForegroundEventFilter): ignores our own UI,
        // system UI and the keyboard; debounces repeats; only the package NAME is used.
        // The in-memory lookup is the cheap test and goes before any prefs read.
        val m = matcher
        val brand = if (pkg != null) m?.match(pkg) else null
        val now = SystemClock.uptimeMillis()
        when (ForegroundEventFilter.decide(pkg, self, imePackage(now), brand != null, lastPkg, lastAt, now, COOLDOWN_MS)) {
            ForegroundEventFilter.Action.IGNORE, ForegroundEventFilter.Action.DEBOUNCED -> return
            ForegroundEventFilter.Action.RESET -> { lastPkg = null; cancelRecheck(); return }
            ForegroundEventFilter.Action.INTERVENE -> {}
        }
        if (brand == null || pkg == null) return

        if (!AppBlockPolicy.isEnabled(this)) { cancelRecheck(); return }   // master switch off

        if (!AppBlockPolicy.shouldBlock(this, brand)) {           // disabled category / schedule / temp unlock
            scheduleRecheck(brand)    // an unlock ending or a schedule opening must apply to this running app
            return
        }
        cancelRecheck()

        lastPkg = pkg
        lastAt = now

        intervene(brand)
    }

    private fun intervene(brand: PackageBlocklist.Brand) {
        // A blocked app that is already running re-launches its OWN activity
        // (BAL_ALLOW_FOREGROUND) the instant we cover it, burying a block screen
        // we start over it — so the screen just flashes and vanishes. First send
        // the blocked app to the background (home): a backgrounded app can't win
        // the foreground race. Then show the block screen over the launcher.
        // BlockActivity re-opens the app itself if the user taps "Open anyway".
        performGlobalAction(GLOBAL_ACTION_HOME)

        val intent = Intent(this, BlockActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
            .putExtra(BlockActivity.EXTRA_BRAND_ID, brand.brandId)
            .putExtra(BlockActivity.EXTRA_DISPLAY_NAME, brand.displayName)
            .putExtra(BlockActivity.EXTRA_CATEGORY, brand.category)
            .putExtra(BlockActivity.EXTRA_PACKAGE_ID, brand.packageId)
            // The curated food metadata rides along with the app grouping. Without
            // it the block screen can only tell the recipe selector "fast_food",
            // which is what roughly two thirds of all packages share.
            .putExtra(BlockActivity.EXTRA_FOOD_CATEGORY, brand.foodCategory)
            .putExtra(BlockActivity.EXTRA_FOOD_TYPE, brand.foodType)
            .putExtra(BlockActivity.EXTRA_SPECIALTIES, ArrayList(brand.specialties))
        // Let the home transition settle first, otherwise the block screen can
        // land beneath the launcher mid-transition.
        handler.postDelayed({
            runCatching { startActivity(intent) }
                .onFailure { Log.w(TAG, "could not show block screen") }
        }, LAUNCH_DELAY_MS)
    }

    // Active keyboard package, re-read at most every IME_TTL_MS (a cheap Settings read).
    private var imePkg: String? = null
    private var imeAt = -IME_TTL_MS
    private fun imePackage(now: Long): String? {
        if (now - imeAt >= IME_TTL_MS) {
            imeAt = now
            imePkg = runCatching {
                ForegroundEventFilter.imePackage(
                    android.provider.Settings.Secure.getString(contentResolver, android.provider.Settings.Secure.DEFAULT_INPUT_METHOD))
            }.getOrNull()
        }
        return imePkg
    }

    override fun onInterrupt() { cancelRecheck() }

    companion object {
        private const val TAG = "FitShieldA11y"
        private const val COOLDOWN_MS = 1500L
        private const val IME_TTL_MS = 30_000L
        private const val LAUNCH_DELAY_MS = 300L   // let the home transition settle
    }
}
