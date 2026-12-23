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
        handler.removeCallbacksAndMessages(null)   // a pending block screen must not outlive the service
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg.isEmpty() || pkg == self) return                 // never react to our own UI (loop guard)

        // The in-memory package lookup is the cheap test and nearly every event
        // fails it, so it goes before any SharedPreferences read.
        val brand = matcher?.match(pkg) ?: run {
            // Foreground app is not blocked — reset the guard so a later relaunch
            // of a blocked app is handled promptly.
            lastPkg = null
            return
        }

        if (!AppBlockPolicy.isEnabled(this)) return               // master switch off

        if (!AppBlockPolicy.shouldBlock(this, brand)) return      // disabled category / schedule / temp unlock

        val now = SystemClock.uptimeMillis()
        if (pkg == lastPkg && now - lastAt < COOLDOWN_MS) return  // debounce repeat window events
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

    override fun onInterrupt() {}

    companion object {
        private const val TAG = "FitShieldA11y"
        private const val COOLDOWN_MS = 1500L
        private const val LAUNCH_DELAY_MS = 300L   // let the home transition settle
    }
}
