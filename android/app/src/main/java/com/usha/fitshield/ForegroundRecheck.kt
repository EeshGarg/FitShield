package com.usha.fitshield

import java.time.ZoneId

/**
 * When must the app-blocking service look again at the app that is ALREADY in the
 * foreground? Blocking is otherwise decided only on a window-state event, so an
 * app that was let through (a temporary unlock, or the hours outside the schedule)
 * would stay usable after that reason ends, until the user left and came back.
 *
 * Pure and Android-free (it is on the :logic include list): the service reads the
 * clocks and the stored settings and passes plain values in.
 */
object ForegroundRecheck {

    /** Never sleep longer than this, so a stepped clock or an edited setting is noticed. */
    const val MAX_DELAY_MS = 15 * 60_000L
    /** Never spin faster than this, however close the boundary. */
    const val MIN_DELAY_MS = 1_000L
    /** Land just after the boundary, not on it. */
    const val SLACK_MS = 250L

    /**
     * Milliseconds until the next re-check, or null when nothing can change the
     * answer on its own (no live unlock, scheduling off or already inside the window).
     *
     * @param unlockExpiry the foreground brand's stored unlock expiry (wall clock), or null
     * @param msIntoMinute milliseconds elapsed in the current wall-clock minute
     */
    fun nextDelayMs(
        unlockExpiry: Long?,
        now: Long,
        scheduleEnabled: Boolean,
        start: String,
        end: String,
        nowMinutes: Int,
        msIntoMinute: Long,
    ): Long? {
        var best: Long? = null
        if (unlockExpiry != null && UnlockRules.withinGrant(unlockExpiry, now)) {
            best = unlockExpiry - now + SLACK_MS
        }
        // Outside the window nothing is blocked; the window opening is the boundary.
        // (Inside the window the schedule ending only ever unblocks, which needs no re-check.)
        if (scheduleEnabled && !Schedule.withinWindow(true, start, end, nowMinutes)) {
            val from = Schedule.parseMinutes(start)
            if (from != null) {
                val minutes = ((from - nowMinutes) % 1440 + 1440) % 1440
                val d = minutes * 60_000L - msIntoMinute.coerceIn(0L, 59_999L) + SLACK_MS
                best = if (best == null) d else minOf(best, d)
            }
        }
        return best?.coerceIn(MIN_DELAY_MS, MAX_DELAY_MS)
    }

    /**
     * [nextDelayMs] on the instant: the schedule is judged with [Schedule.withinWindowAt]
     * and the window opening is [Schedule.nextStartAfter], so a DST day neither
     * reads a repeated hour as outside the window nor lands an hour late on a
     * skipped start. Production callers use this one.
     *
     * @param unlockRemainingMs [UnlockRules.remainingMs] for [unlockExpiry], which also
     *   honours the monotonic anchor; null judges the unlock by the wall clock alone.
     *   Zero means it is already over, so it is no longer a boundary to wait for.
     */
    fun nextDelayMs(
        unlockExpiry: Long?,
        now: Long,
        scheduleEnabled: Boolean,
        start: String,
        end: String,
        zone: ZoneId,
        unlockRemainingMs: Long? = null,
    ): Long? {
        var best: Long? = null
        if (unlockExpiry != null && UnlockRules.withinGrant(unlockExpiry, now)) {
            val left = unlockRemainingMs ?: (unlockExpiry - now)
            if (left > 0L) best = left + SLACK_MS
        }
        if (scheduleEnabled && !Schedule.withinWindowAt(true, start, end, now, zone)) {
            val opens = Schedule.nextStartAfter(start, end, now, zone)
            if (opens != null) {
                val d = opens - now + SLACK_MS
                best = if (best == null) d else minOf(best, d)
            }
        }
        return best?.coerceIn(MIN_DELAY_MS, MAX_DELAY_MS)
    }
}
