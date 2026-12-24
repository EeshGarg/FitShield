package com.usha.fitshield

/**
 * One block event can grant at most one unlock. The block page can call the
 * native unlock twice (double tap, a retry after a slow bridge call); each real
 * grant is counted against the daily pass limit and cooldown, so a second call
 * must return the first answer without spending another pass or appending
 * another ledger entry.
 *
 * Only a SUCCESSFUL grant is latched. A refusal (daily limit, cooldown) spent
 * nothing, so a later call is evaluated afresh. [reset] opens the latch for a new
 * block event (onNewIntent). [snapshot]/[restore] carry it across recreation so a
 * recreated activity does not grant the same event twice.
 *
 * Android-free: listed in android/logic/build.gradle and tested in LogicTests.kt.
 */
class UnlockLatch {
    private var granted: String? = null

    /** Runs [grant] at most once to success; [isOk] says whether its result was a grant. */
    @Synchronized
    fun once(isOk: (String) -> Boolean, grant: () -> String): String {
        granted?.let { return it }
        val result = grant()
        if (isOk(result)) granted = result
        return result
    }

    @Synchronized fun isGranted(): Boolean = granted != null
    @Synchronized fun reset() { granted = null }
    @Synchronized fun snapshot(): String? = granted
    @Synchronized fun restore(saved: String?) { if (saved != null) granted = saved }
}
