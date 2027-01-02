package com.usha.fitshield

/**
 * Pure decision logic for [FitShieldAccessibilityService], extracted so it can be
 * tested without an AccessibilityEvent. It sees only a package NAME and timing;
 * it has no access to (and the service never reads) any screen content.
 *
 * TYPE_WINDOW_STATE_CHANGED also fires for dialogs, the keyboard (IME), system UI
 * (shade, volume, recents), split-screen/PiP windows and our own BlockActivity.
 * Those are not "the user switched app", so they must neither trigger a block nor
 * clear the debounce state (otherwise a keyboard opening over a blocked app would
 * reset the cooldown and the next event would re-trigger).
 */
object ForegroundEventFilter {

    enum class Action {
        /** Not a foreground switch we care about (own package, system UI, IME, blank). Leave state alone. */
        IGNORE,
        /** A real foreground app that is not blocked: clear the debounce so a later relaunch is handled. */
        RESET,
        /** Blocked app inside the cooldown window: swallow the duplicate event. */
        DEBOUNCED,
        /** Blocked app: run policy checks, then intervene. */
        INTERVENE,
    }

    const val SYSTEM_UI = "com.android.systemui"

    /** The code package (the manifest namespace), not the applicationId that [decide] gets as `self`. */
    private const val OWN_MAIN_ACTIVITY = "com.usha.fitshield.MainActivity"

    /**
     * Does a window event from our OWN package end a pending re-check? Only the
     * dashboard does: it means the user is in FitShield now, even with no launcher
     * event in between (opened from the keep-alive notification). Our BlockActivity
     * and our toasts must not cancel a debounce re-check.
     */
    fun ownWindowEndsWatch(className: String?): Boolean = className == OWN_MAIN_ACTIVITY

    /**
     * @param pkg      event package name (may be null/empty)
     * @param self     our own package
     * @param imePkg   package of the active input method, or null if unknown
     * @param isBlockedPackage whether [pkg] is in the blocklist (cheap in-memory test)
     * @param lastPkg  package last intervened on, or null
     * @param lastAt   uptime millis of that intervention
     * @param now      current uptime millis
     */
    fun decide(
        pkg: String?,
        self: String,
        imePkg: String?,
        isBlockedPackage: Boolean,
        lastPkg: String?,
        lastAt: Long,
        now: Long,
        cooldownMs: Long,
    ): Action {
        if (pkg.isNullOrEmpty() || pkg == self || pkg == SYSTEM_UI) return Action.IGNORE
        if (imePkg != null && pkg == imePkg && !isBlockedPackage) return Action.IGNORE
        if (!isBlockedPackage) return Action.RESET
        if (pkg == lastPkg && now - lastAt < cooldownMs) return Action.DEBOUNCED
        return Action.INTERVENE
    }

    /** Package part of Settings.Secure.DEFAULT_INPUT_METHOD ("pkg/Class"), or null. */
    fun imePackage(flattened: String?): String? =
        flattened?.substringBefore('/')?.takeIf { it.isNotEmpty() }
}
