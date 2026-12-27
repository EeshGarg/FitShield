package com.usha.fitshield

import java.util.Calendar

/**
 * The opt-in daily limit and cooldown for temporary unlocks, with no Android in it.
 *
 * Same rule as `evaluatePassLimit` / `appendPassLedger` in
 * extension/fitshield-core.js, and `passDailyLimit` (0 = off, 1-20) and
 * `passCooldownMinutes` (0 = off, 0-240) are the SAME settings keys, so one
 * backup carries them to both platforms. Both default to off.
 *
 * The ledger is a list of grant timestamps (epoch ms). "Today" is the local
 * calendar day, so a 23- or 25-hour daylight-saving day is still one day. A grant
 * counts when it is on or after the start of today and no more than
 * [FUTURE_MS] ahead of now, with NO other upper bound: stepping the wall clock
 * backwards leaves the grants already made ahead of "now", where they still
 * count, so a clock change never refunds anything. Only an entry more than three
 * days ahead is ignored, so a clock once set to 2031 cannot lock the limit for
 * years. Stepping FORWARD past local midnight does start a new day; with no
 * network and no permission to ask for one, nothing can tell that from time
 * passing.
 */
object PassLimit {

    const val MAX_DAILY_LIMIT = 20
    const val MAX_COOLDOWN_MINUTES = 240
    internal const val LEDGER_MAX = 64
    private const val FUTURE_MS = 72L * 60L * 60_000L

    /**
     * [ok] is false with [reason] "daily-limit" ([resetsAt] set) or "cooldown"
     * ([availableAt] set). [left] is -1 when no limit is set. [nextAt] is 0 when an
     * unlock is available now.
     */
    data class Verdict(
        val ok: Boolean,
        val reason: String,
        val resetsAt: Long,
        val availableAt: Long,
        val used: Int,
        val left: Int,
        val nextAt: Long
    )

    /** Local midnight at the start of the day containing [at], plus [dayOffset] days. */
    fun localMidnight(at: Long, dayOffset: Int): Long {
        val c = Calendar.getInstance()
        c.timeInMillis = at
        c.set(Calendar.HOUR_OF_DAY, 0)
        c.set(Calendar.MINUTE, 0)
        c.set(Calendar.SECOND, 0)
        c.set(Calendar.MILLISECOND, 0)
        c.add(Calendar.DAY_OF_MONTH, dayOffset)
        return c.timeInMillis
    }

    /** Settings values arrive as JSON text of any shape; anything unusable is 0 (off). */
    fun clamp(raw: Int, max: Int): Int = raw.coerceIn(0, max)

    /**
     * The ledger from already-decoded JSON values, tolerant of anything: non-numbers,
     * NaN, infinities and non-positive values are dropped. The text form is
     * `PassLimit.parse(raw)` in PassLimitStore.kt, which needs org.json and so cannot
     * live in this Android-free file.
     */
    fun parseValues(values: List<Any?>): List<Long> {
        val out = ArrayList<Long>()
        for (v in values) {
            if (v is Number) {
                val ms = v.toDouble()
                if (!ms.isNaN() && ms > 0.0 && ms < 8.64e15) out.add(ms.toLong())
            }
        }
        return out.takeLast(LEDGER_MAX)
    }

    fun evaluate(ledger: List<Long>, limit: Int, cooldownMinutes: Int, now: Long): Verdict {
        val lim = clamp(limit, MAX_DAILY_LIMIT)
        val cool = clamp(cooldownMinutes, MAX_COOLDOWN_MINUTES)
        val dayStart = localMidnight(now, 0)
        // Every in-bound entry decides the cooldown (a 23:50 grant still holds at
        // 00:05); only today's entries count toward the daily limit.
        val inBounds = ledger.filter { it <= now + FUTURE_MS }
        val counted = inBounds.filter { it >= dayStart }
        val latest = inBounds.maxOrNull() ?: 0L
        val used = counted.size
        val left = if (lim > 0) maxOf(0, lim - used) else -1
        val resetsAt = localMidnight(maxOf(now, latest), 1)
        val cooldownEnd = if (cool > 0 && latest > 0L) latest + cool * 60_000L else 0L
        if (lim > 0 && used >= lim) {
            return Verdict(false, "daily-limit", resetsAt, 0L, used, left, resetsAt)
        }
        if (cooldownEnd > now) {
            return Verdict(false, "cooldown", 0L, cooldownEnd, used, left, cooldownEnd)
        }
        return Verdict(true, "", 0L, 0L, used, left, 0L)
    }

    /**
     * The ledger after one more grant at [now]: yesterday's and today's entries,
     * newest [LEDGER_MAX]. Pruning starts from the older of "yesterday by this
     * clock" and "yesterday by the ledger's own newest entry", so a clock stepped
     * forward cannot erase the real day's grants and defeat the daily limit. A
     * clock outside 1..year 9999 cannot date a grant: nothing is added or pruned.
     */
    fun append(ledger: List<Long>, now: Long): List<Long> {
        if (now <= 0L || now > MAX_SANE_CLOCK_MS) return ledger.takeLast(LEDGER_MAX)
        val newest = ledger.maxOrNull() ?: now
        val keepFrom = minOf(localMidnight(now, -1), localMidnight(newest, -1))
        return (ledger.filter { it >= keepFrom } + now).takeLast(LEDGER_MAX)
    }

    private const val MAX_SANE_CLOCK_MS = 253402300799999L
}
