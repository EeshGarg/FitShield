package com.usha.fitshield

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/**
 * The "block only during scheduled hours" window, with no Android in it.
 *
 * The arithmetic lives apart from [AppBlockPolicy] because that class needs a
 * Context to read preferences, and a class that needs a Context cannot be run by
 * the Node suite. Overnight windows (22:00 to 02:00) are the case worth pinning:
 * they wrap past midnight, so the naive `now in start..end` is false for every
 * minute of them.
 *
 * The window is INCLUSIVE at the start and EXCLUSIVE at the end, and
 * `start == end` means the WHOLE DAY — which is `windowActive` in
 * extension/fitshield-core.js, the reference implementation. This file used to
 * say `now in start..end`, inclusive at both ends, with `start == end` meaning
 * that single minute. Both differences were real and both went the same way:
 * Android blocked a minute the user had not asked for at the end of every
 * window, and read an all-day window as sixty seconds of blocking a day.
 *
 * Nothing flagged it, because each platform had a green test asserting its own
 * answer — `test/schedule.test.js` pinned exclusivity and
 * `test/android-packet-filter.test.js` pinned inclusivity, for the same stored
 * `18:00`-`23:00`. Two suites can certify a disagreement indefinitely if neither
 * ever compares itself to the other. They do now: the harness runs THIS function
 * and `evaluateSchedule` over one table of boundary minutes and asserts the
 * answers match.
 */
object Schedule {

    /** "18:30" -> 1110 minutes past midnight. Null when it is not a time. */
    fun parseMinutes(hhmm: String): Int? {
        // core's normalizeTime: String.trim() first, then TIME_PATTERN, so no sign, no padding
        // and no one-digit minutes get through, but surrounding whitespace does. Kotlin's own
        // trim() has a different whitespace set (no no-break space, but control chars), so the
        // JS set is spelled out; tools/gen-logic-parity.js pins the two together.
        val text = hhmm.trim { isJsSpace(it) }
        if (!TIME.matches(text)) return null
        val parts = text.split(":")
        val h = parts[0].toIntOrNull() ?: return null
        val m = parts[1].toIntOrNull() ?: return null
        return h * 60 + m
    }

    /** ECMAScript WhiteSpace and LineTerminator, which is what String.prototype.trim strips. */
    private fun isJsSpace(c: Char): Boolean =
        c in '\u0009'..'\u000D' || c == ' ' || c == '\u00A0' || c == '\u1680' || c in '\u2000'..'\u200A' ||
            c == '\u2028' || c == '\u2029' || c == '\u202F' || c == '\u205F' || c == '\u3000' || c == '\uFEFF'

    private val TIME = Regex("([01]?[0-9]|2[0-3]):([0-5][0-9])")

    /**
     * True when blocking should be active at [nowMinutes].
     *
     * Scheduling off means always active, and so does a window that cannot be
     * parsed: a malformed time must not be a silent way to switch protection
     * off, which is the direction this has to fail in.
     *
     * Core reaches the SAME answer by a different route, which is worth knowing
     * before anyone "fixes" this to match it more literally: `normalizeSchedule`
     * DROPS a window whose times will not parse, an empty window list normalizes
     * the mode to "always", and `evaluateSchedule` then returns
     * `{active: true, reason: "always"}`. So both platforms keep blocking; core
     * gets there by discarding the window and Android by ignoring the parse
     * failure. `windowActive` alone returns false, which is why reading that
     * function in isolation suggests a divergence that is not there — the
     * malformed cases are in the parity table in
     * test/android-packet-filter.test.js precisely so that stays checked.
     */
    fun withinWindow(enabled: Boolean, start: String, end: String, nowMinutes: Int): Boolean {
        if (!enabled) return true
        val from = parseMinutes(start) ?: return true
        val to = parseMinutes(end) ?: return true
        // start == end is the WHOLE DAY, as core reads it. `now in from..to` gave
        // it exactly one minute — so "block all day", the most absolute thing this
        // setting can say, was the weakest schedule it could express.
        if (from == to) return true
        // Inclusive at the start, EXCLUSIVE at the end. With 18:00-23:00 the
        // window closes AT 23:00, rather than running through 23:00:59.
        return if (from < to) nowMinutes >= from && nowMinutes < to
        else nowMinutes >= from || nowMinutes < to
    }

    /**
     * [withinWindow] decided on the INSTANT, which is what core's `windowCoversMoment`
     * does. Wall minutes alone are wrong on a fall-back day: a 01:30-06:00 window
     * that has started would read inactive for the repeated 01:30-02:00 hour. An
     * occurrence that began today (or yesterday, for an overnight window) is active
     * from its FIRST start instant until its LAST end instant, so blocking never
     * lifts across a repeated hour (more friction, not less). A start inside a
     * spring-forward gap resolves to the transition instant.
     *
     * Same fail-closed rules as [withinWindow]: off, unparseable, or start == end
     * (the whole day) all mean active.
     */
    fun withinWindowAt(enabled: Boolean, start: String, end: String, nowMs: Long, zone: ZoneId): Boolean {
        if (!enabled) return true
        val from = parseMinutes(start) ?: return true
        val to = parseMinutes(end) ?: return true
        if (from == to) return true
        val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
        val overnight = to < from
        for (back in 0..(if (overnight) 1 else 0)) {
            val begins = momentAt(zone, today.minusDays(back.toLong()), from, last = false)
            val ends = momentAt(zone, today.plusDays((if (overnight) 1 - back else -back).toLong()), to, last = true)
            if (begins <= nowMs && nowMs < ends) return true
        }
        return false
    }

    /**
     * The next instant after [nowMs] at which a window START occurs (the first
     * occurrence of the start time, the transition instant when it is skipped), or
     * null when the window cannot be parsed or is the whole day. Searches today and
     * the next two days, which is enough for a daily window.
     */
    fun nextStartAfter(start: String, end: String, nowMs: Long, zone: ZoneId): Long? {
        val from = parseMinutes(start) ?: return null
        val to = parseMinutes(end) ?: return null
        if (from == to) return null
        val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
        for (offset in 0L..2L) {
            val m = momentAt(zone, today.plusDays(offset), from, last = false)
            if (m > nowMs) return m
        }
        return null
    }

    /**
     * Epoch millis of [minutes] past local midnight on [date]. In a repeated
     * (fall-back) hour the wall time occurs twice: the earlier instant, or the
     * later when [last]. A skipped (spring-forward) time resolves to the instant
     * of the transition, which is when the schedule actually flips.
     */
    fun momentAt(zone: ZoneId, date: LocalDate, minutes: Int, last: Boolean): Long {
        val local = date.atTime(minutes / 60, minutes % 60)
        val rules = zone.rules
        val offsets = rules.getValidOffsets(local)
        return when (offsets.size) {
            1 -> local.toInstant(offsets[0]).toEpochMilli()
            2 -> local.toInstant(offsets[if (last) 1 else 0]).toEpochMilli()
            else -> (rules.getTransition(local)?.instant ?: local.atZone(zone).toInstant()).toEpochMilli()
        }
    }
}
