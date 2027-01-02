package com.usha.fitshield

/**
 * The decision half of a temporary app unlock, with no Android in it: whether a
 * stored unlock still holds, and how a grant is sized. [AppBlockPolicy] reads the
 * clocks, the boot id and the stored JSON and passes them in as plain values, so
 * the rule can be executed by the :logic:logicTest task with time and boot ids
 * chosen by the test.
 */
object UnlockRules {

    /** No unlock is longer than a grant can make it (240 minutes). */
    const val MAX_UNLOCK_MS = 240 * 60_000L
    const val MIN_MINUTES = 1
    const val MAX_MINUTES = 240

    /**
     * The monotonic companion record stored with each unlock, field for field as
     * read from storage (so a missing field carries the same default as before):
     * [expiry] is `e` (-1 when absent), [grantedElapsed] is `a` (elapsedRealtime at
     * grant, -1 when absent), [bootId] is `b` ("" when absent), [duration] is `d`
     * (granted duration ms, 0 when absent).
     */
    class Anchor(val expiry: Long, val grantedElapsed: Long, val bootId: String, val duration: Long)

    /** Minutes asked for, held to the range a grant allows. */
    fun clampMinutes(minutes: Int): Int = minutes.coerceIn(MIN_MINUTES, MAX_MINUTES)

    /**
     * Identifies the current boot: the system boot count when readable (>= 0),
     * otherwise the wall time at boot rounded to the minute, which a wall-clock
     * step also changes, so the fallback fails toward the wall check.
     */
    fun bootIdOf(bootCount: Int, wallNow: Long, elapsedNow: Long): String =
        if (bootCount >= 0) "c$bootCount" else "w" + ((wallNow - elapsedNow) / 60_000L)

    /**
     * [expiry] is in the future and no further out than a grant can make it. Overflow-safe:
     * `expiry - now` wraps for a hostile expiry (Long.MAX_VALUE) with a negative [now], so
     * the subtraction only happens once [now] is known non-negative; a negative clock
     * reads as expired.
     */
    fun withinGrant(expiry: Long, now: Long): Boolean =
        now >= 0L && expiry > now && expiry <= now + MAX_UNLOCK_MS.coerceAtMost(Long.MAX_VALUE - now)

    /**
     * Is the unlock for a brand still in force? [expiry] is its stored wall-clock
     * expiry (null when it has none).
     *
     * An unlock is never longer than a grant makes it, so an expiry further out
     * than [MAX_UNLOCK_MS] is a tampered record or a clock stepped far backwards and
     * counts as expired. Within the same boot the monotonic clock is authoritative
     * too, so a smaller backward wall-clock step cannot stretch the unlock. A legacy
     * record (no anchor), an anchor that does not belong to this expiry, a different
     * boot, or an anchor that is not self-consistent falls back to the wall-clock
     * rule alone.
     */
    fun isUnlocked(expiry: Long?, now: Long, anchor: Anchor?, bootId: String, elapsedNow: Long): Boolean {
        if (expiry == null) return false
        if (!withinGrant(expiry, now)) return false
        if (anchor == null) return true
        if (anchor.expiry != expiry) return true
        if (anchor.bootId != bootId) return true
        val delta = elapsedNow - anchor.grantedElapsed
        if (anchor.duration <= 0L || anchor.duration > MAX_UNLOCK_MS || anchor.grantedElapsed < 0L || delta < 0L) return true
        return delta < anchor.duration
    }

    /**
     * How much longer [isUnlocked] will keep answering true, in milliseconds (0 when it
     * no longer does). The same rules: the wall-clock expiry, shortened by the monotonic
     * anchor when that anchor is usable for this expiry and this boot, so a clock set
     * back cannot postpone the moment the unlock is looked at again.
     */
    fun remainingMs(expiry: Long, now: Long, anchor: Anchor?, bootId: String, elapsedNow: Long): Long {
        if (!withinGrant(expiry, now)) return 0L
        val wall = expiry - now
        if (anchor == null || anchor.expiry != expiry || anchor.bootId != bootId) return wall
        val delta = elapsedNow - anchor.grantedElapsed
        if (anchor.duration <= 0L || anchor.duration > MAX_UNLOCK_MS || anchor.grantedElapsed < 0L || delta < 0L) return wall
        return minOf(wall, (anchor.duration - delta).coerceAtLeast(0L))
    }
}
