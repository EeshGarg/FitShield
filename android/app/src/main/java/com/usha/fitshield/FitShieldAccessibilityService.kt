package com.usha.fitshield

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.pm.PackageManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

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

    // True while the pending recheck is the short debounce one (a re-entry inside the
    // cooldown). That one is about a single app switch, so the NEXT real window event
    // ends it. The unlock-expiry recheck is not: a foreign window (assistant, bubble,
    // autofill, split-screen sibling) must never cancel it.
    private var debounceWatch = false

    private fun cancelRecheck() {
        handler.removeCallbacks(recheck)
        watched = null
        debounceWatch = false
    }

    /**
     * The one place a recheck is posted. [delayOverride] is the short debounce wait;
     * otherwise the policy says when the unlock or schedule next changes the answer.
     */
    private fun scheduleRecheck(brand: PackageBlocklist.Brand, delayOverride: Long? = null) {
        handler.removeCallbacks(recheck)
        debounceWatch = delayOverride != null
        val delay = delayOverride ?: runCatching { AppBlockPolicy.recheckDelayMs(this, brand) }.getOrNull()
        if (delay == null) { watched = null; return }
        watched = brand
        handler.postDelayed(recheck, delay)
    }

    /** Re-entry of a blocked app inside the cooldown: look again when the cooldown ends. */
    private fun scheduleDebounceRecheck(brand: PackageBlocklist.Brand, remainingMs: Long) =
        scheduleRecheck(brand, remainingMs.coerceIn(0L, COOLDOWN_MS) + ForegroundRecheck.SLACK_MS)

    // The recheck cannot run while the screen is off, and a plain uptime delay does not
    // advance in deep sleep. The screen coming back (keyguard dismissed) re-runs it, and
    // the decision itself reads the wall clock at that moment, never the delay.
    private val userPresent = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val brand = watched ?: return
            scheduleRecheck(brand, USER_PRESENT_DELAY_MS)
        }
    }
    private var userPresentRegistered = false

    private fun registerUserPresent() {
        if (userPresentRegistered) return
        userPresentRegistered = runCatching {
            val filter = IntentFilter(Intent.ACTION_USER_PRESENT)
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(userPresent, filter, Context.RECEIVER_NOT_EXPORTED)
            else registerReceiver(userPresent, filter)
        }.isSuccess
    }

    private fun unregisterUserPresent() {
        if (!userPresentRegistered) return
        userPresentRegistered = false
        runCatching { unregisterReceiver(userPresent) }
    }

    // The matcher is cached for the service's life, but PackageBlocklist.shared() deliberately
    // does not cache an empty (failed) load. So an empty matcher is re-fetched on events, a
    // bounded number of times and no faster than MATCHER_RETRY_MS, never on every event.
    // Is this window an Activity of its package, as opposed to an overlay, bubble, assistant
    // panel, autofill popup or a dialog a service shows? canRetrieveWindowContent is false, so
    // the event's className is all we have: a className that resolves through
    // PackageManager.getActivityInfo to an Activity of that package is a real foreground
    // switch (the launcher counts); anything else (no className, a View/Dialog class, an
    // unresolvable or package-invisible component) is treated as an overlay and must not
    // cancel enforcement. Cached per component: the lookup is a binder call.
    private val activityCache = HashMap<String, Boolean>()

    private fun isActivityWindow(pkg: String, cls: String?): Boolean {
        if (cls.isNullOrEmpty()) return false
        val key = "$pkg/$cls"
        activityCache[key]?.let { return it }
        val isActivity = try {
            packageManager.getActivityInfo(ComponentName(pkg, cls), 0); true
        } catch (e: PackageManager.NameNotFoundException) { false }
        catch (e: Exception) { false }
        if (activityCache.size >= 256) activityCache.clear()
        activityCache[key] = isActivity
        return isActivity
    }

    // Packages of the windows on screen right now, or null when that cannot be known.
    // getWindows() needs canRetrieveWindowContent + flagRetrieveInteractiveWindows, which this
    // service deliberately does not declare (it cannot read screen content), so on the shipped
    // config the list is empty and every caller falls back to the plain behaviour.
    @Suppress("DEPRECATION")
    private fun visiblePackages(): Set<String>? = runCatching {
        val out = HashSet<String>()
        for (w in windows.orEmpty()) {
            val root: AccessibilityNodeInfo? = w.root
            root?.packageName?.toString()?.let { out.add(it) }
            runCatching { root?.recycle() }
        }
        if (out.isEmpty()) null else out
    }.getOrNull()

    private fun watchedVisible(brand: PackageBlocklist.Brand): Boolean? = visiblePackages()?.contains(brand.packageId)

    /** A foreign window took focus: should the pending unlock-expiry recheck survive it? */
    private fun keepRecheckOnForeignWindow(pkg: String?, cls: String?): Boolean {
        val brand = watched ?: return false
        val isActivity = pkg != null && isActivityWindow(pkg, cls)
        val visible = if (isActivity && !debounceWatch) watchedVisible(brand) else null
        return ForegroundRecheck.keepRecheckOnForeignWindow(debounceWatch, isActivity, visible)
    }

    private var matcherTries = 0
    private var matcherTriedAt = 0L

    private fun refreshMatcher(now: Long) {
        if (matcherTries >= MATCHER_MAX_TRIES) return
        if (matcherTries > 0 && now - matcherTriedAt < MATCHER_RETRY_MS) return
        matcherTries++
        matcherTriedAt = now
        matcher = PackageBlocklist.shared(this)
    }

    private fun recheckForeground() {
        val brand = watched ?: return
        if (!AppBlockPolicy.isEnabled(this)) { watched = null; return }
        // Screen off: nothing is on screen to block, and the same app window comes back
        // with no new window event. Keep `watched`; the ACTION_USER_PRESENT receiver
        // re-runs this when the user returns.
        val pm = getSystemService(POWER_SERVICE) as? android.os.PowerManager
        if (pm != null && !pm.isInteractive) return
        // Split-screen / picture-in-picture: the unlocked app may no longer be on screen at all.
        if (!ForegroundRecheck.shouldReevaluate(watchedVisible(brand))) { watched = null; debounceWatch = false; return }
        watched = null
        debounceWatch = false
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
        matcherTries = 0
        matcher = PackageBlocklist.shared(this)
        matcherTries = 1
        matcherTriedAt = SystemClock.uptimeMillis()
        registerUserPresent()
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
        unregisterUserPresent()
        cancelRecheck()
        handler.removeCallbacksAndMessages(null)   // a pending block screen must not outlive the service
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        unregisterUserPresent()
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
        val now = SystemClock.uptimeMillis()
        if (matcher == null || matcher?.size == 0) refreshMatcher(now)
        val m = matcher
        val brand = if (pkg != null) m?.match(pkg) else null
        when (ForegroundEventFilter.decide(pkg, self, imePackage(now), brand != null, lastPkg, lastAt, now, COOLDOWN_MS)) {
            ForegroundEventFilter.Action.IGNORE -> return
            ForegroundEventFilter.Action.DEBOUNCED -> {
                // A quick return via recents is not a free pass: look again when the cooldown ends.
                if (brand != null) scheduleDebounceRecheck(brand, COOLDOWN_MS - (now - lastAt))
                return
            }
            ForegroundEventFilter.Action.RESET -> {
                lastPkg = null
                // A window of another package that is an Activity is a real foreground switch:
                // stop watching the unlocked app (no false block over the new app). Anything
                // else (overlay, assistant, bubble, autofill) says nothing about whether the
                // unlocked app is still in front, so it must not cancel the unlock-expiry
                // recheck; that re-verifies the wall clock at fire time. A pending debounce
                // recheck is about one switch, so any real window ends it.
                if (!keepRecheckOnForeignWindow(pkg, event.className?.toString())) cancelRecheck()
                return
            }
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
        private const val USER_PRESENT_DELAY_MS = 400L
        private const val MATCHER_RETRY_MS = 15_000L
        private const val MATCHER_MAX_TRIES = 6
    }
}
