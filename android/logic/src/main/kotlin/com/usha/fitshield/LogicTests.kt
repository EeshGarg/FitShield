package com.usha.fitshield

import java.time.Instant
import java.time.ZoneId
import java.time.zone.ZoneOffsetTransition
import java.time.zone.ZoneRulesProvider
import java.util.Calendar
import java.util.TimeZone
import kotlin.system.exitProcess

/*
 * Behaviour tests for the Android-free decision logic, run by :logic:logicTest on a
 * plain JVM with nothing but the Kotlin stdlib. TAP-like output, non-zero exit when
 * any check fails. Time, boot ids and clocks are always passed in; nothing here
 * reads the real clock. Cases mirror test/breaker-3-passlimit.test.js,
 * test/pass-limit-pending.test.js and test/schedule.test.js where the JS engine
 * shares the semantics.
 */

private var total = 0
private var failures = 0

private fun check(name: String, body: () -> Unit) {
    total++
    try {
        body()
        println("ok $total - $name")
    } catch (t: Throwable) {
        failures++
        println("not ok $total - $name")
        println("  # ${t.javaClass.simpleName}: ${t.message}")
    }
}

private fun <T> eq(actual: T, expected: T, what: String = "value") {
    if (actual != expected) throw AssertionError("$what: expected <$expected> but was <$actual>")
}

private fun yes(cond: Boolean, what: String) {
    if (!cond) throw AssertionError(what)
}

private const val MIN = 60_000L
private const val HOUR = 60 * MIN

/** Wall-clock time in the default zone (the tests choose it). */
private fun local(y: Int, mo: Int, d: Int, h: Int = 0, mi: Int = 0, s: Int = 0): Long {
    val c = Calendar.getInstance()
    c.clear()
    c.set(y, mo - 1, d, h, mi, s)
    return c.timeInMillis
}

private fun withZone(id: String, body: () -> Unit) {
    val saved = TimeZone.getDefault()
    TimeZone.setDefault(TimeZone.getTimeZone(id))
    try { body() } finally { TimeZone.setDefault(saved) }
}

private fun passLimitTests() {
    withZone("America/New_York") {
        val noon = local(2026, 6, 10, 12)

        check("PassLimit: no limit and no cooldown always allows, left is -1") {
            val v = PassLimit.evaluate(listOf(noon - MIN), 0, 0, noon)
            yes(v.ok, "ok")
            eq(v.left, -1, "left")
            eq(v.nextAt, 0L, "nextAt")
        }
        check("PassLimit: limit reached refuses with daily-limit and resets at the next local midnight") {
            val ledger = listOf(local(2026, 6, 10, 9), local(2026, 6, 10, 10))
            val v = PassLimit.evaluate(ledger, 2, 0, noon)
            yes(!v.ok, "refused")
            eq(v.reason, "daily-limit", "reason")
            eq(v.used, 2, "used")
            eq(v.left, 0, "left")
            eq(v.resetsAt, local(2026, 6, 11), "resetsAt")
            eq(v.nextAt, local(2026, 6, 11), "nextAt")
        }
        check("PassLimit: one under the limit allows and reports what is left") {
            val v = PassLimit.evaluate(listOf(local(2026, 6, 10, 9)), 2, 0, noon)
            yes(v.ok, "ok")
            eq(v.used, 1, "used")
            eq(v.left, 1, "left")
        }
        check("PassLimit: yesterday's grants do not count toward today's limit") {
            val v = PassLimit.evaluate(listOf(local(2026, 6, 9, 23, 59)), 1, 0, noon)
            yes(v.ok, "ok")
            eq(v.used, 0, "used")
        }
        check("PassLimit: the limit lifts at local midnight exactly (23:59:59 refused, 00:00:00 allowed)") {
            val ledger = listOf(local(2026, 6, 10, 10))
            yes(!PassLimit.evaluate(ledger, 1, 0, local(2026, 6, 10, 23, 59, 59)).ok, "before midnight")
            yes(PassLimit.evaluate(ledger, 1, 0, local(2026, 6, 11)).ok, "at midnight")
        }
        check("PassLimit: a cooldown spans midnight (a 23:50 grant still holds at 00:05, ends at 00:20)") {
            val ledger = listOf(local(2026, 6, 10, 23, 50))
            val v = PassLimit.evaluate(ledger, 0, 30, local(2026, 6, 11, 0, 5))
            yes(!v.ok, "refused")
            eq(v.reason, "cooldown", "reason")
            eq(v.availableAt, local(2026, 6, 11, 0, 20), "availableAt")
            eq(v.nextAt, local(2026, 6, 11, 0, 20), "nextAt")
            yes(PassLimit.evaluate(ledger, 0, 30, local(2026, 6, 11, 0, 20)).ok, "allowed at the end instant")
        }
        check("PassLimit: the daily limit outranks the cooldown when both apply") {
            val ledger = listOf(noon - MIN)
            eq(PassLimit.evaluate(ledger, 1, 30, noon).reason, "daily-limit", "reason")
        }
        check("PassLimit: DST spring-forward day (23 hours) is one day: a 01:30 grant blocks 03:30 and resets at the next midnight") {
            val ledger = listOf(local(2026, 3, 8, 1, 30))
            val v = PassLimit.evaluate(ledger, 1, 0, local(2026, 3, 8, 3, 30))
            yes(!v.ok, "refused")
            eq(v.resetsAt, local(2026, 3, 9), "resetsAt")
            eq(local(2026, 3, 9) - local(2026, 3, 8), 23 * HOUR, "the day is 23 hours")
            yes(PassLimit.evaluate(ledger, 1, 0, local(2026, 3, 9)).ok, "next day allowed")
        }
        check("PassLimit: DST fall-back day (25 hours) is one day: a 00:30 grant still blocks at 23:59") {
            val ledger = listOf(local(2026, 11, 1, 0, 30))
            val v = PassLimit.evaluate(ledger, 1, 0, local(2026, 11, 1, 23, 59))
            yes(!v.ok, "refused")
            eq(v.resetsAt, local(2026, 11, 2), "resetsAt")
            eq(local(2026, 11, 2) - local(2026, 11, 1), 25 * HOUR, "the day is 25 hours")
        }
        check("PassLimit: localMidnight over leap day and year end") {
            eq(PassLimit.localMidnight(local(2028, 2, 28, 12), 1), local(2028, 2, 29), "2028-02-29")
            eq(PassLimit.localMidnight(local(2028, 2, 29, 12), 1), local(2028, 3, 1), "2028-03-01")
            eq(PassLimit.localMidnight(local(2027, 2, 28, 12), 1), local(2027, 3, 1), "2027-03-01")
            eq(PassLimit.localMidnight(local(2026, 12, 31, 23, 30), 1), local(2027, 1, 1), "new year")
        }
        check("PassLimit: stepping the clock back never refunds (entries ahead of now still count)") {
            val grantedAt = local(2026, 6, 10, 12)
            val stepped = grantedAt - 2 * HOUR
            val v = PassLimit.evaluate(listOf(grantedAt), 1, 0, stepped)
            yes(!v.ok, "still refused after a 2 hour step back")
            eq(v.used, 1, "used")
        }
        check("PassLimit: stepping back across midnight does not refund either, and the reset follows the newest grant") {
            val grantedAt = local(2026, 6, 11, 0, 10)
            val stepped = local(2026, 6, 10, 23, 50)
            val v = PassLimit.evaluate(listOf(grantedAt), 1, 0, stepped)
            yes(!v.ok, "refused")
            eq(v.resetsAt, local(2026, 6, 12), "resets after the day of the newest grant")
        }
        check("PassLimit: a cooldown also survives a backward step (availableAt stays latest + cooldown)") {
            val grantedAt = local(2026, 6, 10, 12)
            val v = PassLimit.evaluate(listOf(grantedAt), 0, 30, grantedAt - HOUR)
            eq(v.reason, "cooldown", "reason")
            eq(v.availableAt, grantedAt + 30 * MIN, "availableAt")
        }
        check("PassLimit: an entry 71h ahead counts, 73h ahead is ignored (72h bound)") {
            yes(!PassLimit.evaluate(listOf(noon + 71 * HOUR), 1, 0, noon).ok, "71h counts")
            yes(PassLimit.evaluate(listOf(noon + 73 * HOUR), 1, 0, noon).ok, "73h ignored")
            yes(!PassLimit.evaluate(listOf(noon + 72 * HOUR), 1, 0, noon).ok, "exactly 72h counts")
        }
        check("PassLimit: a clock once set to 2031 cannot lock the limit for years") {
            yes(PassLimit.evaluate(listOf(local(2031, 1, 1)), 1, 30, noon).ok, "ok")
        }
        check("PassLimit: two grants at the same instant count twice") {
            eq(PassLimit.evaluate(listOf(noon - 1, noon - 1), 5, 0, noon).used, 2, "used")
        }
        check("PassLimit: out-of-range settings clamp (limit 0-20, cooldown 0-240, negatives off)") {
            eq(PassLimit.clamp(99, PassLimit.MAX_DAILY_LIMIT), 20, "limit")
            eq(PassLimit.clamp(-3, PassLimit.MAX_DAILY_LIMIT), 0, "negative limit")
            eq(PassLimit.clamp(1_000_000, PassLimit.MAX_COOLDOWN_MINUTES), 240, "cooldown")
            val ledger = listOf(noon - HOUR)
            eq(PassLimit.evaluate(ledger, 0, 1_000_000, noon + MIN).availableAt, noon - HOUR + 240 * MIN, "cooldown clamped to 240 min")
            yes(PassLimit.evaluate(ledger, -5, -5, noon).ok, "negatives mean off")
        }
        check("PassLimit.parseValues: NaN, infinities, non-positive, non-numbers and out-of-range are dropped") {
            val raw: List<Any?> = listOf(1.5e12, Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 0, -5L, "123", null, true, 8.64e15, 8.64e15 + 1, 7L, 2.5e12)
            eq(PassLimit.parseValues(raw), listOf(1_500_000_000_000L, 7L, 2_500_000_000_000L), "kept")
        }
        check("PassLimit.parseValues: keeps only the newest 64 entries") {
            val parsed = PassLimit.parseValues((1L..100L).toList())
            eq(parsed.size, 64, "size")
            eq(parsed.first(), 37L, "first")
            eq(parsed.last(), 100L, "last")
        }
        check("PassLimit.parseValues: a NaN or far-future ledger entry cannot refund or lock") {
            val ledger = PassLimit.parseValues(listOf(Double.NaN, noon + 100 * HOUR))
            yes(PassLimit.evaluate(ledger, 1, 30, noon).ok, "ok")
        }
        check("PassLimit.append: keeps yesterday and today, drops older, adds now last") {
            val old = local(2026, 6, 8, 12)
            val yesterday = local(2026, 6, 9, 8)
            val today = local(2026, 6, 10, 8)
            eq(PassLimit.append(listOf(old, yesterday, today), noon), listOf(yesterday, today, noon), "ledger")
        }
        check("PassLimit.append: caps the ledger at 64") {
            val many = (1..80).map { noon - it * MIN }.sorted()
            val out = PassLimit.append(many, noon)
            eq(out.size, 64, "size")
            eq(out.last(), noon, "newest last")
        }
        check("PassLimit: a grant loop honours the limit exactly (mirrors the JS per-day loop)") {
            var ledger = emptyList<Long>()
            var granted = 0
            for (i in 0 until 40) {
                val now = noon + i * 10 * MIN
                if (PassLimit.evaluate(ledger, 5, 1, now).ok) { ledger = PassLimit.append(ledger, now); granted++ }
            }
            eq(granted, 5, "granted")
        }
    }
    check("PassLimit: the day boundary follows the default zone (UTC)") {
        withZone("UTC") {
            val ledger = listOf(local(2026, 6, 10, 23, 30))
            yes(!PassLimit.evaluate(ledger, 1, 0, local(2026, 6, 10, 23, 59)).ok, "same UTC day")
            yes(PassLimit.evaluate(ledger, 1, 0, local(2026, 6, 11)).ok, "next UTC day")
        }
    }
}

private fun passLimitChangeTests() {
    withZone("America/New_York") {
        val now = local(2026, 6, 10, 12)
        val midnight = local(2026, 6, 11)
        fun st(limit: Int, cooldown: Int, pending: PassLimitChange.Pending? = null) = PassLimitChange.State(limit, cooldown, pending)

        check("PassLimitChange: a lower non-zero limit tightens immediately") {
            eq(PassLimitChange.request(st(5, 0), 3, null, now), st(3, 0), "state")
        }
        check("PassLimitChange: setting a limit where there was none tightens immediately") {
            eq(PassLimitChange.request(st(0, 0), 4, null, now), st(4, 0), "state")
        }
        check("PassLimitChange: a higher cooldown tightens immediately") {
            eq(PassLimitChange.request(st(0, 10), null, 30, now), st(0, 30), "state")
        }
        check("PassLimitChange: removing the limit is held until local midnight, the limit in force is unchanged") {
            eq(PassLimitChange.request(st(3, 0), 0, null, now), st(3, 0, PassLimitChange.Pending(0, 0, midnight)), "state")
        }
        check("PassLimitChange: raising the limit is held until local midnight") {
            eq(PassLimitChange.request(st(3, 15), 10, null, now), st(3, 15, PassLimitChange.Pending(10, 15, midnight)), "state")
        }
        check("PassLimitChange: a lower cooldown is held until local midnight") {
            eq(PassLimitChange.request(st(2, 30), null, 5, now), st(2, 30, PassLimitChange.Pending(2, 5, midnight)), "state")
        }
        check("PassLimitChange: a tighten cancels the pending loosening of that field") {
            val pending = PassLimitChange.Pending(0, 0, midnight)
            eq(PassLimitChange.request(st(3, 0, pending), 3, null, now), st(3, 0), "same value as in force cancels")
            eq(PassLimitChange.request(st(3, 0, pending), 2, null, now), st(2, 0), "stricter replaces the pending value and applies")
        }
        check("PassLimitChange: tightening one field leaves the other field's pending loosening alone") {
            val pending = PassLimitChange.Pending(3, 5, midnight)
            val next = PassLimitChange.request(st(3, 30, pending), 2, null, now)
            eq(next.limit, 2, "limit tightened")
            eq(next.pending, PassLimitChange.Pending(2, 5, midnight), "cooldown still pending")
        }
        check("PassLimitChange: a later request keeps the original effectiveAt (cannot be pushed out)") {
            val pending = PassLimitChange.Pending(0, 0, midnight)
            val next = PassLimitChange.request(st(3, 0, pending), null, null, now + 3 * HOUR)
            eq(next.pending?.effectiveAt, midnight, "effectiveAt")
        }
        check("PassLimitChange: a request with no fields changes nothing") {
            eq(PassLimitChange.request(st(3, 10), null, null, now), st(3, 10), "state")
        }
        check("PassLimitChange: requested values clamp (limit 99 -> 20, cooldown 999 -> 240)") {
            eq(PassLimitChange.request(st(0, 0), 99, 999, now), st(20, 240), "state")
        }
        check("PassLimitChange: settle applies a due pending change at exactly effectiveAt and clears it") {
            val s = st(3, 0, PassLimitChange.Pending(0, 0, midnight))
            eq(PassLimitChange.settle(s, midnight), st(0, 0), "applied")
        }
        check("PassLimitChange: settle before effectiveAt returns the same state, and settling twice is idempotent") {
            val s = st(3, 0, PassLimitChange.Pending(0, 0, midnight))
            yes(PassLimitChange.settle(s, midnight - 1) === s, "unchanged instance before it is due")
            val once = PassLimitChange.settle(s, midnight + HOUR)
            val twice = PassLimitChange.settle(once, midnight + 2 * HOUR)
            eq(once, twice, "idempotent")
            yes(twice === once, "second settle returns the same instance (nothing to write)")
        }
        check("PassLimitChange.pendingFrom: a non-number limit or cooldown is no pending change") {
            eq(PassLimitChange.pendingFrom("3", 0, midnight, now), null, "string limit")
            eq(PassLimitChange.pendingFrom(3, null, midnight, now), null, "missing cooldown")
            eq(PassLimitChange.pendingFrom(null, null, null, now), null, "empty")
            eq(PassLimitChange.pendingFrom(true, false, midnight, now), null, "booleans")
        }
        check("PassLimitChange.pendingFrom: a missing, past or implausible effectiveAt becomes the next local midnight") {
            eq(PassLimitChange.pendingFrom(0, 0, null, now)?.effectiveAt, midnight, "missing")
            eq(PassLimitChange.pendingFrom(0, 0, 0, now)?.effectiveAt, midnight, "zero")
            eq(PassLimitChange.pendingFrom(0, 0, -5L, now)?.effectiveAt, midnight, "negative")
            eq(PassLimitChange.pendingFrom(0, 0, now + 50 * HOUR, now)?.effectiveAt, midnight, "more than 49h ahead")
            eq(PassLimitChange.pendingFrom(0, 0, "soon", now)?.effectiveAt, midnight, "not a number")
            eq(PassLimitChange.pendingFrom(0, 0, now + 48 * HOUR, now)?.effectiveAt, now + 48 * HOUR, "within 49h is kept")
        }
        check("PassLimitChange.pendingFrom: values clamp and NaN reads as off") {
            eq(PassLimitChange.pendingFrom(99, 999, midnight, now), PassLimitChange.Pending(20, 240, midnight), "clamped")
            eq(PassLimitChange.pendingFrom(Double.NaN, -4, midnight, now), PassLimitChange.Pending(0, 0, midnight), "NaN and negative")
        }
        check("PassLimitChange.storedInt: JSON-quoted, fractional, junk and out-of-range stored values") {
            eq(PassLimitChange.storedInt(null, 20), 0, "absent")
            eq(PassLimitChange.storedInt("\"7\"", 20), 7, "quoted")
            eq(PassLimitChange.storedInt("3.9", 20), 3, "fractional truncates")
            eq(PassLimitChange.storedInt("abc", 20), 0, "junk")
            eq(PassLimitChange.storedInt("NaN", 20), 0, "NaN")
            eq(PassLimitChange.storedInt("1e9", 20), 20, "huge")
            eq(PassLimitChange.storedInt("-3", 20), 0, "negative")
        }
        check("PassLimitChange.requestedInt: only finite numbers are accepted") {
            eq(PassLimitChange.requestedInt("3"), 3, "plain")
            eq(PassLimitChange.requestedInt(" \"4\" "), 4, "quoted with spaces")
            eq(PassLimitChange.requestedInt("NaN"), null, "NaN")
            eq(PassLimitChange.requestedInt("Infinity"), null, "Infinity")
            eq(PassLimitChange.requestedInt("abc"), null, "junk")
            eq(PassLimitChange.requestedInt(null), null, "absent")
        }
        check("PassLimitChange.applyRaw: a malformed value refuses the whole write") {
            eq(PassLimitChange.applyRaw(st(3, 0), "abc", null, now), null, "bad limit")
            eq(PassLimitChange.applyRaw(st(3, 0), "2", "NaN", now), null, "bad cooldown")
        }
        check("PassLimitChange.applyRaw: settles a due pending change first, then applies the request") {
            val s = st(3, 0, PassLimitChange.Pending(0, 0, now - HOUR))
            eq(PassLimitChange.applyRaw(s, "\"2\"", null, now), st(2, 0), "state")
        }
        check("PassLimitChange.applyRaw: applying the same write twice is idempotent") {
            val first = PassLimitChange.applyRaw(st(3, 0), "0", "0", now)!!
            eq(PassLimitChange.applyRaw(first, "0", "0", now), first, "loosening twice keeps one pending")
            val tight = PassLimitChange.applyRaw(st(3, 0), "2", "10", now)!!
            eq(PassLimitChange.applyRaw(tight, "2", "10", now), tight, "tightening twice")
        }
        check("PassLimitChange: limit 0 then back to 3 before midnight cannot buy unlimited unlocks") {
            val a = PassLimitChange.applyRaw(st(3, 0), "0", null, now)!!
            eq(a.limit, 3, "the limit in force is still 3")
            eq(PassLimitChange.applyRaw(a, "3", null, now + MIN)!!, st(3, 0), "back to 3 cancels the pending change")
        }
        check("PassLimitChange: a Settings reset (both limit keys removed) replaces a held pending loosening with the defaults") {
            val held = st(5, 30, PassLimitChange.Pending(8, 10, midnight))
            val a = PassLimitChange.applyRaw(held, "0", null, now)!!
            val b = PassLimitChange.applyRaw(a, null, "0", now)!!
            eq(b, st(5, 30, PassLimitChange.Pending(0, 0, midnight)), "in force unchanged, pending is the defaults")
        }
        check("PassLimitChange: a reset with in-force 0/0 clears any pending record") {
            val held = st(0, 0, PassLimitChange.Pending(3, 3, midnight))
            val a = PassLimitChange.applyRaw(held, "0", null, now)!!
            val b = PassLimitChange.applyRaw(a, null, "0", now)!!
            eq(b, st(0, 0), "no pending record")
        }
        check("PassLimitChange: a factory reset (limit and cooldown 0/0 in one write) keeps the limits and holds the defaults until midnight") {
            val a = PassLimitChange.applyRaw(st(3, 30), "0", "0", now)!!
            eq(a, st(3, 30, PassLimitChange.Pending(0, 0, midnight)), "in force unchanged, defaults pending")
            eq(PassLimitChange.applyRaw(a, "0", "0", now), a, "a second reset keeps the one pending record")
            eq(PassLimitChange.settle(a, midnight), st(0, 0), "the defaults take effect at midnight")
            eq(PassLimitChange.applyRaw(st(0, 0), "0", "0", now), st(0, 0), "nothing in force: no pending record")
            eq(PassLimitChange.applyRaw(st(3, 30, PassLimitChange.Pending(0, 0, now - HOUR)), "0", "0", now), st(0, 0), "a due change settles first")
        }
        check("BackupSizes: plaintext keeps 2 MiB, an encrypted envelope may be 4 MiB") {
            eq(BackupSizes.importByteCap(false), 2 * 1024 * 1024, "plaintext")
            eq(BackupSizes.importByteCap(true), 4 * 1024 * 1024, "envelope")
            yes(BackupSizes.importByteCap(true) == 2 * BackupSizes.MAX_IMPORT_BYTES, "envelope cap is twice the plaintext cap")
        }
        check("PassLimitChange.limitLooser: 0 is the loosest and a first limit is never looser") {
            yes(PassLimitChange.limitLooser(3, 0), "3 -> 0")
            yes(PassLimitChange.limitLooser(3, 4), "3 -> 4")
            yes(!PassLimitChange.limitLooser(3, 2), "3 -> 2")
            yes(!PassLimitChange.limitLooser(0, 5), "0 -> 5 tightens")
            yes(!PassLimitChange.limitLooser(0, 0), "0 -> 0")
        }
    }
}

private fun unlockTests() {
    val now = 1_800_000_000_000L
    val boot = "c7"
    fun anchor(expiry: Long, elapsed: Long, bootId: String = boot, duration: Long = 5 * MIN) = UnlockRules.Anchor(expiry, elapsed, bootId, duration)

    check("Unlock: no stored unlock, or one that has expired, is locked") {
        yes(!UnlockRules.isUnlocked(null, now, null, boot, 0), "none")
        yes(!UnlockRules.isUnlocked(now - 1, now, null, boot, 0), "expired")
        yes(!UnlockRules.isUnlocked(now, now, null, boot, 0), "expiring this instant")
    }
    check("Unlock: same boot, within the granted duration, is unlocked") {
        val expiry = now + 5 * MIN
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 1_000), boot, 1_000 + 4 * MIN), "4 of 5 minutes")
    }
    check("Unlock: same boot, the monotonic clock ends it even when a backward wall-clock step says it is still open") {
        val expiry = now + 5 * MIN
        val steppedBack = now - 2 * MIN
        yes(UnlockRules.isUnlocked(expiry, steppedBack, null, boot, 0), "wall rule alone would still hold it open")
        yes(!UnlockRules.isUnlocked(expiry, steppedBack, anchor(expiry, 1_000), boot, 1_000 + 5 * MIN), "5 monotonic minutes passed")
        yes(!UnlockRules.isUnlocked(expiry, steppedBack, anchor(expiry, 1_000), boot, 1_000 + 9 * MIN), "well past")
    }
    check("Unlock: the duration boundary is exclusive (delta == duration is locked, one ms less is open)") {
        val expiry = now + 5 * MIN
        yes(!UnlockRules.isUnlocked(expiry, now, anchor(expiry, 0), boot, 5 * MIN), "equal")
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 0), boot, 5 * MIN - 1), "one ms less")
    }
    check("Unlock: after a reboot (different boot id) the wall-clock rule alone decides") {
        val expiry = now + 5 * MIN
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 1_000, "c6"), boot, 1_000 + 99 * MIN), "still valid by wall clock")
        yes(!UnlockRules.isUnlocked(now - 1, now, anchor(now - 1, 1_000, "c6"), boot, 0), "expired by wall clock")
    }
    check("Unlock: a legacy record with no anchor is governed by the wall clock") {
        yes(UnlockRules.isUnlocked(now + MIN, now, null, boot, 5 * HOUR), "valid")
        yes(!UnlockRules.isUnlocked(now - MIN, now, null, boot, 0), "expired")
    }
    check("Unlock: an anchor that belongs to a different expiry is ignored") {
        val expiry = now + 5 * MIN
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry - MIN, 0), boot, 99 * MIN), "falls back to the wall rule")
    }
    check("Unlock: the 240-minute cap (an expiry further out than a grant could make is treated as expired)") {
        yes(UnlockRules.isUnlocked(now + 240 * MIN, now, null, boot, 0), "exactly 240 minutes")
        yes(!UnlockRules.isUnlocked(now + 240 * MIN + 1, now, null, boot, 0), "one ms over")
        yes(!UnlockRules.isUnlocked(Long.MAX_VALUE, now, null, boot, 0), "tampered far-future expiry")
        yes(!UnlockRules.isUnlocked(now + 4 * HOUR + MIN, now - 3 * HOUR, null, boot, 0), "clock stepped far back")
    }
    check("Unlock: a self-inconsistent anchor falls back to the wall rule (bad duration, no grant clock, elapsed before the grant)") {
        val expiry = now + 5 * MIN
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 0, duration = 0), boot, 99 * MIN), "zero duration")
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 0, duration = 241 * MIN), boot, 99 * MIN), "duration over the cap")
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, -1), boot, 99 * MIN), "no grant clock")
        yes(UnlockRules.isUnlocked(expiry, now, anchor(expiry, 10 * MIN), boot, 5 * MIN), "elapsed before the grant")
    }
    check("Unlock.bootIdOf: boot count when readable, else wall time at boot to the minute") {
        eq(UnlockRules.bootIdOf(12, now, 5_000), "c12", "count")
        eq(UnlockRules.bootIdOf(0, now, 5_000), "c0", "zero is a real count")
        eq(UnlockRules.bootIdOf(-1, 10 * MIN + 30_000, 30_000), "w10", "fallback")
        yes(UnlockRules.bootIdOf(-1, now + 5 * MIN, 0) != UnlockRules.bootIdOf(-1, now, 0), "a wall step changes the fallback id")
    }
    check("Unlock.clampMinutes: held to 1..240") {
        eq(UnlockRules.clampMinutes(0), 1, "zero")
        eq(UnlockRules.clampMinutes(-9), 1, "negative")
        eq(UnlockRules.clampMinutes(5), 5, "plain")
        eq(UnlockRules.clampMinutes(10_000), 240, "huge")
    }
}

private fun settingsTests() {
    check("SettingsRules.clampInt: clamps to the range, rounds, rejects non-finite and non-numbers") {
        eq(SettingsRules.clampInt(99, 0.0, 20.0), 20L, "over")
        eq(SettingsRules.clampInt(-4, 0.0, 20.0), 0L, "under")
        eq(SettingsRules.clampInt(2.5, 0.0, 20.0), 3L, "rounds half up")
        eq(SettingsRules.clampInt(7L, 1.0, 240.0), 7L, "in range")
        eq(SettingsRules.clampInt(Double.NaN, 0.0, 20.0), null, "NaN")
        eq(SettingsRules.clampInt(Double.POSITIVE_INFINITY, 0.0, 20.0), null, "infinity")
        eq(SettingsRules.clampInt("5", 0.0, 20.0), null, "string")
        eq(SettingsRules.clampInt(true, 0.0, 20.0), null, "boolean")
        eq(SettingsRules.clampInt(null, 0.0, 20.0), null, "null")
    }
    check("SettingsRules.clampInt: the engine's ranges (timer 10..900, pass 1..240, cooldown 0..240)") {
        eq(SettingsRules.clampInt(1, 10.0, 900.0), 10L, "timer low")
        eq(SettingsRules.clampInt(5000, 10.0, 900.0), 900L, "timer high")
        eq(SettingsRules.clampInt(0, 1.0, 240.0), 1L, "pass low")
        eq(SettingsRules.clampInt(1e18, 0.0, 240.0), 240L, "cooldown high")
    }
    check("SettingsRules.clampNumber: bounds and non-finite") {
        eq(SettingsRules.clampNumber(3.25, 0.0, 100.0), 3.25, "in range keeps fraction")
        eq(SettingsRules.clampNumber(-1.0, 0.0, 100.0), 0.0, "under")
        eq(SettingsRules.clampNumber(1e9, 0.0, 100_000.0), 100_000.0, "over")
        eq(SettingsRules.clampNumber(Double.NaN, 0.0, 1.0), null, "NaN")
    }
    check("SettingsRules.isTime: 24-hour HH:MM only") {
        for (ok in listOf("00:00", "09:05", "18:30", "23:59")) yes(SettingsRules.isTime(ok), "$ok valid")
        for (bad in listOf("24:00", "7:30", "12:60", "12:5", "1230", "12:30:00", "", " 12:30", "ab:cd")) yes(!SettingsRules.isTime(bad), "'$bad' invalid")
    }
    check("SettingsRules.isClean: control characters and bidi marks are hostile, ordinary text is not") {
        yes(SettingsRules.isClean("Pizza Place \u00e9 \uD83C\uDF55"), "ordinary text and emoji")
        yes(!SettingsRules.isClean("a\u0000b"), "NUL")
        yes(!SettingsRules.isClean("a\nb"), "newline is a control char")
        yes(!SettingsRules.isClean("evil\u202Egnp.exe"), "RLO override")
        yes(!SettingsRules.isClean("x\u2066y"), "isolate")
        yes(!SettingsRules.isClean("x\u200Fy"), "RLM")
        yes(!SettingsRules.isClean("\uFEFFx"), "BOM")
    }
}

private fun scheduleTests() {
    fun at(h: Int, m: Int) = h * 60 + m

    check("Schedule.parseMinutes: valid, invalid and boundary times") {
        eq(Schedule.parseMinutes("18:30"), 1110, "18:30")
        eq(Schedule.parseMinutes("00:00"), 0, "midnight")
        eq(Schedule.parseMinutes("23:59"), 1439, "last minute")
        eq(Schedule.parseMinutes("24:00"), null, "24:00")
        eq(Schedule.parseMinutes("12:60"), null, "minute 60")
        eq(Schedule.parseMinutes("12"), null, "no colon")
        eq(Schedule.parseMinutes("1:2:3"), null, "three parts")
        eq(Schedule.parseMinutes("ab:cd"), null, "letters")
        eq(Schedule.parseMinutes(""), null, "empty")
    }
    check("Schedule: scheduling off is always active") {
        yes(Schedule.withinWindow(false, "18:00", "23:00", at(3, 0)), "off")
    }
    check("Schedule: a same-day window is inclusive at the start and exclusive at the end") {
        yes(!Schedule.withinWindow(true, "18:00", "23:00", at(17, 59)), "before")
        yes(Schedule.withinWindow(true, "18:00", "23:00", at(18, 0)), "start")
        yes(Schedule.withinWindow(true, "18:00", "23:00", at(22, 59)), "last minute")
        yes(!Schedule.withinWindow(true, "18:00", "23:00", at(23, 0)), "end")
    }
    check("Schedule: an overnight window (22:00-02:00) wraps past midnight") {
        yes(!Schedule.withinWindow(true, "22:00", "02:00", at(21, 59)), "21:59")
        yes(Schedule.withinWindow(true, "22:00", "02:00", at(22, 0)), "22:00")
        yes(Schedule.withinWindow(true, "22:00", "02:00", at(23, 59)), "23:59")
        yes(Schedule.withinWindow(true, "22:00", "02:00", at(0, 0)), "00:00")
        yes(Schedule.withinWindow(true, "22:00", "02:00", at(1, 59)), "01:59")
        yes(!Schedule.withinWindow(true, "22:00", "02:00", at(2, 0)), "02:00 exclusive")
        yes(!Schedule.withinWindow(true, "22:00", "02:00", at(12, 0)), "midday")
    }
    check("Schedule: a window ending at midnight (20:00-00:00) covers the evening") {
        yes(Schedule.withinWindow(true, "20:00", "00:00", at(23, 59)), "23:59")
        yes(!Schedule.withinWindow(true, "20:00", "00:00", at(0, 0)), "00:00")
    }
    check("Schedule: start == end is the whole day, as the engine's windowActive reads it") {
        for (m in listOf(0, 359, 360, 1080, 1439)) yes(Schedule.withinWindow(true, "06:00", "06:00", m), "minute $m")
    }
    // DST cases decided on the instant; expected values computed by the JS engine
    // (evaluateSchedule) in a child process with TZ set to each zone.
    check("Schedule.withinWindowAt: DST transitions match the engine on the instant") {
        val cases = listOf(
            Triple("America/New_York", "01:30-06:00", listOf(1793510400000L to false, 1793511600000L to true, 1793513400000L to true, 1793515200000L to true, 1793530740000L to true, 1793530800000L to false)),
            Triple("America/New_York", "02:30-04:00", listOf(1772951400000L to false, 1772953140000L to false, 1772953200000L to true)),
            Triple("America/New_York", "22:00-02:00", listOf(1793511000000L to true, 1793514600000L to true, 1793516400000L to false)),
            Triple("Europe/London", "01:30-03:00", listOf(1792888800000L to true, 1792890600000L to true, 1792892400000L to true, 1792897200000L to false)),
            Triple("Australia/Lord_Howe", "01:45-03:00", listOf(1775313600000L to false, 1775314200000L to true, 1775316000000L to true, 1775320200000L to false))
        )
        for ((zone, window, points) in cases) {
            val (start, end) = window.split("-")
            for ((ms, expected) in points) {
                eq(Schedule.withinWindowAt(true, start, end, ms, java.time.ZoneId.of(zone)), expected, "$zone $window at $ms")
            }
        }
    }
    check("Schedule.momentAt: a repeated wall time resolves to its first or last occurrence") {
        val ny = java.time.ZoneId.of("America/New_York")
        val day = java.time.LocalDate.of(2026, 11, 1)
        eq(Schedule.momentAt(ny, day, 90, false), 1793511000000L, "01:30 first (EDT)")
        eq(Schedule.momentAt(ny, day, 90, true), 1793514600000L, "01:30 last (EST)")
    }
    check("Schedule: a malformed window fails toward blocking, never toward off") {
        yes(Schedule.withinWindow(true, "bogus", "23:00", at(3, 0)), "bad start")
        yes(Schedule.withinWindow(true, "18:00", "24:00", at(3, 0)), "bad end")
        yes(Schedule.withinWindow(true, "", "", at(3, 0)), "empty")
    }
}

private fun breakerFixTests() {
    check("CountRules: counts above Int.MAX do not wrap") {
        eq(CountRules.nextCount(3000000000L), 3000000001L, "long")
        eq(CountRules.nextCount("\"3000000000\""), 3000000001L, "quoted text")
        eq(CountRules.nextCount(2147483647), 2147483648L, "Int.MAX + 1")
    }
    check("CountRules: unusable or extreme values read as 0 and cap at 1e12") {
        eq(CountRules.nextCount(null), 1L, "null")
        eq(CountRules.nextCount("abc"), 1L, "text")
        eq(CountRules.nextCount(-5), 1L, "negative")
        eq(CountRules.nextCount(Double.NaN), 1L, "NaN")
        eq(CountRules.nextCount(Double.POSITIVE_INFINITY), 1L, "infinity")
        eq(CountRules.nextCount(1.0e12), CountRules.MAX_COUNT, "cap")
        eq(CountRules.nextCount(1.0e30), CountRules.MAX_COUNT, "huge")
    }
    check("PassLimitChange: a pending Long above Int.MAX clamps, never wraps to 0 (off)") {
        val p = PassLimitChange.pendingFrom(4294967296L, 4294967326L, 1L, 1_000L)!!
        eq(p.limit, PassLimit.MAX_DAILY_LIMIT, "limit")
        eq(p.cooldown, PassLimit.MAX_COOLDOWN_MINUTES, "cooldown")
        eq(PassLimitChange.clampNumber(-3L, 20), 0, "negative")
        eq(PassLimitChange.clampNumber(Double.NaN, 20), 0, "NaN")
    }
    check("PassLimitChange: an out-of-range limit in force reads clamped, as core's passLimitPair") {
        val out = PassLimitChange.applyRaw(PassLimitChange.State(21, 300, null), null, "60", 1_000L)!!
        eq(out.limit, 20, "limit 21 clamps to 20")
        eq(out.cooldown, 300.coerceAtMost(PassLimit.MAX_COOLDOWN_MINUTES), "cooldown clamps to 240")
        // 60 is below the clamped 240 in force, so it is a loosening: held to midnight.
        val p = out.pending
        eq(p != null, true, "the lower cooldown is held, not applied")
        eq("${p!!.limit},${p.cooldown},${p.effectiveAt}", "20,60,${PassLimit.localMidnight(1_000L, 1)}", "held at the clamped limit, until the next local midnight")
    }
    check("PassLimitChange: an out-of-range limit in force does not keep a pending change alive") {
        val p = PassLimitChange.pendingFrom(20.0, 20.0, -1.0, 4_102_444_800_000L)
        val out = PassLimitChange.applyRaw(PassLimitChange.State(21, 0, p), null, "1000000000000000", 4_102_444_800_000L)!!
        eq("${out.limit},${out.cooldown},${out.pending}", "20,240,null", "pending (20,240) equals in force (20,240), so it is dropped")
    }
    check("PassLimitChange: a fractional effectiveAt below 1 is already due, not 'missing'") {
        val p = PassLimitChange.pendingFrom(4294967296.0, 25.0, 0.5, 0L)!!
        eq(p.effectiveAt, 0L, "floor(0.5) = 0, as core's Math.floor")
        val out = PassLimitChange.applyRaw(PassLimitChange.State(17, 68, p), "-1000000000000", "-1000000000000", 0L)!!
        eq(out.limit, 20, "pending limit settled and clamped")
        eq(out.cooldown, 25, "pending cooldown settled")
    }
    check("Schedule: parseMinutes accepts only core's TIME_PATTERN shapes") {
        eq(Schedule.parseMinutes("7:05"), 425, "7:05")
        eq(Schedule.parseMinutes("07:05"), 425, "07:05")
        eq(Schedule.parseMinutes("23:59"), 1439, "23:59")
        listOf("7:5", "+7:+5", "-0:-0", "07:005", "7:+5", "24:00", "7:60", "007:05", "7:05:", "").forEach {
            yes(Schedule.parseMinutes(it) == null, "rejects '$it'")
        }
        // core trims before matching (String.trim), so surrounding whitespace is accepted.
        eq(Schedule.parseMinutes("7:05\n"), 425, "trailing newline")
        eq(Schedule.parseMinutes("\u00a07:05\u3000"), 425, "no-break space and ideographic space")
        yes(Schedule.parseMinutes("\u180e7:05") == null, "U+180E is not whitespace to ES2016+")
        yes(Schedule.withinWindow(true, "7:5", "23:00", 180), "malformed keeps blocking")
    }
}

private fun foregroundRecheckTests() {
    val off = "18:00"; val end = "23:00"
    fun d(exp: Long?, sched: Boolean = false, nowMin: Int = 600, into: Long = 0L) =
        ForegroundRecheck.nextDelayMs(exp, 1_000_000L, sched, off, end, nowMin, into)
    check("ForegroundRecheck: no unlock and no schedule has nothing to wait for") { eq(d(null), null, "none") }
    check("ForegroundRecheck: a live unlock re-checks just after its expiry") { eq(d(1_000_000L + 120_000L), 120_250L, "delay") }
    check("ForegroundRecheck: an expired unlock needs no timer") { eq(d(999_999L), null, "expired") }
    check("ForegroundRecheck: an implausibly far expiry is ignored (tampered record)") {
        eq(d(1_000_000L + UnlockRules.MAX_UNLOCK_MS + 1), null, "far")
    }
    check("ForegroundRecheck: a long unlock is capped so a stepped clock is noticed") {
        eq(d(1_000_000L + 3_600_000L), ForegroundRecheck.MAX_DELAY_MS, "cap")
    }
    check("ForegroundRecheck: the delay never drops below the floor") { eq(d(1_000_000L + 10L), ForegroundRecheck.MIN_DELAY_MS, "floor") }
    check("ForegroundRecheck: schedule opening in 5 minutes is sooner than a long unlock") {
        eq(d(1_000_000L + 3_600_000L, true, 17 * 60 + 55, 30_000L), 270_250L, "boundary")
    }
    check("ForegroundRecheck: an unlock ending sooner than the schedule wins") {
        eq(d(1_000_000L + 60_000L, true, 600), 60_250L, "unlock")
    }
    check("ForegroundRecheck: inside the window with no unlock needs no timer") { eq(d(null, true, 19 * 60), null, "inside") }
    check("ForegroundRecheck: an overnight window opening after midnight wraps") {
        eq(ForegroundRecheck.nextDelayMs(null, 0L, true, "22:00", "02:00", 21 * 60 + 59, 59_000L), 1_250L, "wrap")
    }
    check("ForegroundRecheck: a malformed or all-day schedule schedules nothing") {
        eq(ForegroundRecheck.nextDelayMs(null, 0L, true, "7:5", "23:00", 100, 0L), null, "malformed")
        eq(ForegroundRecheck.nextDelayMs(null, 0L, true, "10:00", "10:00", 100, 0L), null, "all day")
    }
}

private fun ownWindowAndAnchoredRecheckTests() {
    check("ForegroundEventFilter.ownWindowEndsWatch: only our MainActivity ends a pending re-check") {
        yes(ForegroundEventFilter.ownWindowEndsWatch("com.usha.fitshield.MainActivity"), "dashboard")
        yes(!ForegroundEventFilter.ownWindowEndsWatch("com.usha.fitshield.BlockActivity"), "block screen")
        yes(!ForegroundEventFilter.ownWindowEndsWatch("android.widget.Toast"), "toast")
        yes(!ForegroundEventFilter.ownWindowEndsWatch(null), "no class name")
    }
    val now = 1_000_000_000_000L
    val expiry = now + 35 * MIN
    val anchor = UnlockRules.Anchor(expiry, 0L, "c1", 300_000L)
    check("Unlock.remainingMs: the monotonic anchor bounds the wait after the clock is set back") {
        eq(UnlockRules.remainingMs(expiry, now, anchor, "c1", 60_000L), 240_000L, "anchored")
        eq(UnlockRules.remainingMs(expiry, now, anchor, "c1", 300_000L), 0L, "duration reached")
        eq(UnlockRules.remainingMs(expiry, now, anchor, "c1", 900_000L), 0L, "never negative")
        eq(UnlockRules.remainingMs(expiry, expiry - 1_000L, anchor, "c1", 60_000L), 1_000L, "wall ends first")
    }
    check("Unlock.remainingMs: an unusable anchor or a dead expiry follows the wall clock") {
        eq(UnlockRules.remainingMs(expiry, now, null, "c1", 60_000L), 35 * MIN, "legacy record")
        eq(UnlockRules.remainingMs(expiry, now, anchor, "c2", 60_000L), 35 * MIN, "another boot")
        eq(UnlockRules.remainingMs(expiry, now, UnlockRules.Anchor(expiry - 1, 0L, "c1", 300_000L), "c1", 60_000L), 35 * MIN, "another expiry")
        eq(UnlockRules.remainingMs(expiry, now, UnlockRules.Anchor(expiry, 120_000L, "c1", 300_000L), "c1", 60_000L), 35 * MIN, "elapsed before grant")
        eq(UnlockRules.remainingMs(now, now, anchor, "c1", 60_000L), 0L, "expired")
        eq(UnlockRules.remainingMs(Long.MAX_VALUE, -5L, null, "c1", 0L), 0L, "hostile expiry")
    }
    check("ForegroundRecheck.nextDelayMs waits for the anchored remainder, not the stepped wall clock") {
        val left = UnlockRules.remainingMs(expiry, now, anchor, "c1", 60_000L)
        eq(ForegroundRecheck.nextDelayMs(expiry, now, false, "18:00", "23:00", java.time.ZoneOffset.UTC, left), 240_250L, "anchored")
        eq(ForegroundRecheck.nextDelayMs(expiry, now, false, "18:00", "23:00", java.time.ZoneOffset.UTC), ForegroundRecheck.MAX_DELAY_MS, "wall only")
        eq(ForegroundRecheck.nextDelayMs(expiry, now, false, "18:00", "23:00", java.time.ZoneOffset.UTC, 0L), null, "already over: no 1s spin")
    }
}

// ---------------------------------------------------------------------------
// Cross-engine parity: replays tools/gen-logic-parity.js's fixture (the JS engine's
// answers) against the Kotlin functions. Format and input mappings are documented
// there. A case that fails is named by fixture line number and its input.
// ---------------------------------------------------------------------------

private fun unescapeField(s: String): String {
    if (s.indexOf('\\') < 0) return s
    val sb = StringBuilder()
    var i = 0
    while (i < s.length) {
        val c = s[i]
        if (c != '\\') { sb.append(c); i++; continue }
        when (val n = s[i + 1]) {
            '\\' -> { sb.append('\\'); i += 2 }
            't' -> { sb.append('\t'); i += 2 }
            'n' -> { sb.append('\n'); i += 2 }
            'r' -> { sb.append('\r'); i += 2 }
            'u' -> { sb.append(s.substring(i + 2, i + 6).toInt(16).toChar()); i += 6 }
            else -> throw AssertionError("bad escape \\$n in fixture")
        }
    }
    return sb.toString()
}

private fun ledgerFrom(field: String): List<Any?> =
    if (field == "-") emptyList() else field.split(",").map {
        when (it) {
            "!str" -> "123"
            "!null" -> null
            "!bool" -> true
            "!obj" -> emptyMap<String, Any>()
            else -> it.toDouble()
        }
    }

// SCHED_WINDOW_AT rows are the JS engine's answers under the GENERATOR's tzdata (Node's ICU),
// while Kotlin answers under the JVM's tzdb. When the two disagree about a zone's UTC-offset
// transitions, a row mismatch no longer separates a logic bug from a rules difference, so
// the TZ_RULES fingerprint row (the generator's transitions for that zone) is compared with
// the JVM's own first. Equal transitions: every row of the zone must agree, exactly as
// strict as before. Different transitions: that zone's rows are skipped with a notice and
// not counted as passes. Only zones listed here may diverge, and at most one of them at a
// time; anything else fails. Havana is listed because Cuba changes its DST rules often and
// JDK point releases ship tzdata at different dates (a CI Temurin 17.0.21 run disagreed
// with the generating JDK's 2026b on 30 Havana rows around the November fall-back). The
// CI JDK's actual Cuba rules were not determined; the notice printed on a diverging run
// names the exact transitions. An entry for a zone that is not in the fixture is stale.
private val PARITY_MAY_DIVERGE = setOf("America/Havana")

/** The JVM's offset transitions of [zone] in (fromMs, toMs), in the TZ_RULES row format. */
private fun jvmTransitions(zone: String, fromMs: Long, toMs: Long): String {
    val rules = ZoneId.of(zone).rules
    val out = ArrayList<String>()
    var t: ZoneOffsetTransition? = rules.nextTransition(Instant.ofEpochMilli(fromMs))
    while (t != null && t.instant.toEpochMilli() < toMs) {
        out.add("${t.instant.toEpochMilli()}:${t.offsetBefore.totalSeconds / 60}:${t.offsetAfter.totalSeconds / 60}")
        t = rules.nextTransition(t.instant)
    }
    return if (out.isEmpty()) "-" else out.joinToString(",")
}

private fun parityTests() {
    val stream = Schedule::class.java.classLoader.getResourceAsStream("parity-cases.txt")
        ?: run { check("parity: parity-cases.txt is on the :logic classpath") { yes(false, "resource missing; run npm run gen:parity") }; return }
    val raw = stream.bufferedReader(Charsets.UTF_8).use { it.readLines() }
    val expectedCounts = HashMap<String, Int>()
    val cases = HashMap<String, MutableList<Pair<Int, List<String>>>>()
    raw.forEachIndexed { idx, line ->
        if (line.startsWith("# count ")) {
            val p = line.split(" ")
            expectedCounts[p[2]] = p[3].toInt()
        } else if (line.isNotEmpty() && !line.startsWith("#")) {
            val f = line.split("\t")
            cases.getOrPut(f[0]) { ArrayList() }.add((idx + 1) to f)
        }
    }

    // Replays every case of one kind; collects every failure so one run names them all.
    // `skip` names rows left out of the comparison (never counted as passes).
    var skippedRows = 0
    fun replay(kind: String, skip: (List<String>) -> Boolean = { false }, body: (List<String>) -> String?) {
        check("parity $kind: Kotlin matches the JS engine on every fixture case") {
            val list = cases[kind] ?: emptyList()
            eq(list.size, expectedCounts[kind] ?: -1, "fixture case count for $kind")
            yes(list.isNotEmpty(), "no $kind cases")
            val bad = ArrayList<String>()
            for ((lineNo, f) in list) {
                if (skip(f)) { skippedRows++; continue }
                val msg = try { body(f) } catch (t: Throwable) { "threw ${t.javaClass.simpleName}: ${t.message}" }
                if (msg != null) bad.add("line $lineNo [${f.drop(1).take(8).joinToString(" | ")}]: $msg")
            }
            if (bad.isNotEmpty()) {
                throw AssertionError("${bad.size} of ${list.size} disagree; first ones:\n    " + bad.take(8).joinToString("\n    "))
            }
        }
    }

    // Fingerprints first: which zones' SCHED_WINDOW_AT rows are comparable under this JVM's tzdb.
    val divergent = LinkedHashMap<String, String>() // zone -> notice
    val atZones = (cases["SCHED_WINDOW_AT"] ?: emptyList()).map { it.second[1] }.toSortedSet()
    check("parity TZ_RULES: the JVM's tzdb agrees with the generator's, or only an allowed zone differs") {
        val rows = cases["TZ_RULES"] ?: emptyList()
        eq(rows.size, expectedCounts["TZ_RULES"] ?: -1, "fixture case count for TZ_RULES")
        yes(rows.isNotEmpty(), "TZ_RULES fingerprint rows are missing; run npm run gen:parity")
        val fingerprinted = rows.map { it.second[1] }.toSortedSet()
        eq(fingerprinted, atZones, "every SCHED_WINDOW_AT zone has exactly one TZ_RULES row")
        eq(rows.size, fingerprinted.size, "no zone has two TZ_RULES rows")
        val stale = PARITY_MAY_DIVERGE.filter { it !in fingerprinted }
        yes(stale.isEmpty(), "PARITY_MAY_DIVERGE lists $stale, which the fixture does not cover (stale allowance)")
        for ((_, f) in rows) {
            val zone = f[1]
            val mine = jvmTransitions(zone, f[3].toLong(), f[4].toLong())
            if (mine != f[5]) {
                val version = try { ZoneRulesProvider.getVersions(zone).lastKey() } catch (t: Exception) { "unknown" }
                divergent[zone] = "tzdata mismatch for $zone: generator tzdata ${f[2]} has [${f[5]}], JVM tzdb $version has [$mine]"
            }
        }
        divergent.values.forEach { println("  # NOTICE ${it}; this zone's SCHED_WINDOW_AT rows are skipped, not passed") }
        val jvmVersion = try { ZoneRulesProvider.getVersions("UTC").lastKey() } catch (t: Exception) { "unknown" }
        println("  # parity tzdata: JVM tzdb $jvmVersion, generator ${rows.map { it.second[2] }.toSortedSet().joinToString("/")}, diverging zones: ${divergent.keys}")
        val notAllowed = divergent.keys.filter { it !in PARITY_MAY_DIVERGE }
        yes(notAllowed.isEmpty(), "zones whose tz rules changed without being allowed to: $notAllowed")
        yes(divergent.size <= 1, "more than one zone diverges (${divergent.keys}); that is a logic or fixture problem, not one rules change")
    }
    // Zones that diverge but may not (or more than one) are still compared strictly below.
    val skippedZones: Set<String> =
        if (divergent.size <= 1 && divergent.keys.all { it in PARITY_MAY_DIVERGE }) divergent.keys else emptySet()

    replay("SCHED_PARSE") { f ->
        val got = Schedule.parseMinutes(unescapeField(f[1]))?.toString() ?: "null"
        if (got == f[2]) null else "Kotlin $got, JS ${f[2]}"
    }
    replay("SCHED_WINDOW") { f ->
        val got = if (Schedule.withinWindow(f[1] == "1", unescapeField(f[2]), unescapeField(f[3]), f[4].toInt())) "1" else "0"
        if (got == f[5]) null else "Kotlin $got, JS ${f[5]}"
    }
    replay("SCHED_WINDOW_AT", skip = { f -> f[1] in skippedZones }) { f ->
        val got = if (Schedule.withinWindowAt(true, unescapeField(f[2]), unescapeField(f[3]), f[4].toLong(), java.time.ZoneId.of(f[1]))) "1" else "0"
        if (got == f[5]) null else "Kotlin $got, JS ${f[5]}"
    }
    if (skippedRows > 0) println("  # parity SCHED_WINDOW_AT: $skippedRows rows of $skippedZones skipped (tzdata differs); not counted as passes")
    replay("SETTINGS_TIME") { f ->
        val got = if (SettingsRules.isTime(unescapeField(f[1]))) "1" else "0"
        if (got == f[2]) null else "Kotlin $got, JS ${f[2]}"
    }
    replay("CLAMP_INT") { f ->
        val got = SettingsRules.clampInt(f[3].toDouble(), f[1].toDouble(), f[2].toDouble())?.toString() ?: "null"
        if (got == f[4]) null else "Kotlin $got, JS ${f[4]}"
    }
    replay("PASS_EVAL") { f ->
        var msg: String? = null
        withZone(f[1]) {
            val now = f[4].toLong()
            val v = PassLimit.evaluate(
                PassLimit.parseValues(ledgerFrom(f[5])),
                PassLimitChange.storedInt(f[2], PassLimit.MAX_DAILY_LIMIT),
                PassLimitChange.storedInt(f[3], PassLimit.MAX_COOLDOWN_MINUTES), now
            )
            val got = listOf(if (v.ok) "1" else "0", v.reason.ifEmpty { "-" }, v.resetsAt, v.availableAt, v.used, v.left, v.nextAt).joinToString("\t")
            val want = f.subList(6, 13).joinToString("\t")
            if (got != want) msg = "Kotlin [$got], JS [$want] (ok, reason, resetsAt, availableAt, used, left, nextAt)"
        }
        msg
    }
    replay("PASS_APPEND") { f ->
        var msg: String? = null
        withZone(f[1]) {
            val got = PassLimit.append(PassLimit.parseValues(ledgerFrom(f[3])), f[2].toLong()).joinToString(",").ifEmpty { "-" }
            if (got != f[4]) msg = "Kotlin [$got], JS [${f[4]}]"
        }
        msg
    }
    replay("PASS_REQUEST") { f ->
        var msg: String? = null
        withZone(f[1]) {
            val now = f[2].toLong()
            fun pv(t: String): Any? = when (t) { "-" -> null; "!str" -> "x"; else -> t.toDouble() }
            val state = PassLimitChange.State(f[3].toInt(), f[4].toInt(), PassLimitChange.pendingFrom(pv(f[5]), pv(f[6]), pv(f[7]), now))
            val out = PassLimitChange.applyRaw(state, f[8].takeIf { it != "-" }, f[9].takeIf { it != "-" }, now)
            val got = if (out == null) "rejected" else listOf(
                out.limit, out.cooldown,
                out.pending?.let { "${it.limit},${it.cooldown},${it.effectiveAt}" } ?: "-"
            ).joinToString("\t")
            val want = f.subList(10, 13).joinToString("\t")
            if (got != want) msg = "Kotlin [$got], JS [$want] (limit, cooldown, pending)"
        }
        msg
    }
}

private fun crossPlatformTests() {
    val all = listOf(0, 1, 2, 3, 4, 5, 6)
    fun w(days: List<Int>?, s: String?, e: String?) = CrossPlatformImport.Window(days, s, e)
    fun sites(n: Int) = (0 until n).map { "s$it.example" }
    check("CrossPlatform: a custom site list at the cap parks nothing") {
        val split = CrossPlatformImport.splitCustomSites(sites(500))
        eq(split.park, emptyList<Int>())
        eq(split.overLimit, false)
    }
    check("CrossPlatform: every custom site past the cap is parked") {
        val split = CrossPlatformImport.splitCustomSites(sites(503))
        eq(split.park, listOf(500, 501, 502))
        eq(split.overLimit, true)
    }
    check("CrossPlatform: a repeat of a kept site is not parked, an unusable entry is") {
        val split = CrossPlatformImport.splitCustomSites(sites(500) + listOf(" S0.Example ", null, "", "new.example"))
        eq(split.park, listOf(501, 502, 503))
        eq(split.overLimit, true)
    }
    check("CrossPlatform: junk past the cap is parked without claiming the limit") {
        val split = CrossPlatformImport.splitCustomSites(sites(499) + listOf(null, "not a site"))
        eq(split.park, listOf(500))
        eq(split.overLimit, false)
    }
    check("CrossPlatform: the site cap counts usable distinct entries, not raw ones") {
        val list = listOf("not a site", null) + sites(499) + listOf("https://www.S0.example/x", "new.example", "over.example")
        val keys = list.map { CrossPlatformImport.domainKey(it) }
        val order = CrossPlatformImport.capOrder(keys, list.map { it.isNullOrBlank() }, 500)
        eq(order.take(500).map { keys[it] }, sites(499) + "new.example")
        eq(order.drop(500).map { list[it] }, listOf("not a site", "over.example"))
    }
    check("CrossPlatform: 500 repeats of one domain do not displace the next") {
        val keys = List(500) { "a.com" } + "b.com"
        eq(CrossPlatformImport.capOrder(keys, keys.map { false }, 500), listOf(0, 500))
    }
    check("CrossPlatform: an unusable alternative does not take one of the 60 places") {
        val keys = listOf<String?>(null) + (1..60).map { it.toString() }
        val order = CrossPlatformImport.capOrder(keys, keys.map { false }, 60)
        eq(order, (1..60).toList() + 0)
    }
    check("CrossPlatform: the domain key follows the extension's parser") {
        eq(CrossPlatformImport.domainKey(" HTTPS://user@www.Example.com.:8443/a?b "), "example.com")
        eq(CrossPlatformImport.domainKey("bücher.de"), "xn--bcher-kva.de")
        eq(CrossPlatformImport.domainKey("co.uk"), "co.uk")
        for (bad in listOf("", "localhost", "not a host", "a.1", "1.2.3.4")) eq(CrossPlatformImport.domainKey(bad), null, bad)
    }
    check("CrossPlatform: one daily window maps exactly") {
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(all, "19:30", "02:00"))),
            CrossPlatformImport.Flat(true, "19:30", "02:00", true))
    }
    check("CrossPlatform: a window with no days means every day, times are zero-padded") {
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(null, "9:05", "17:00"))),
            CrossPlatformImport.Flat(true, "09:05", "17:00", true))
    }
    check("CrossPlatform: two windows are not carried and fail toward blocking all day") {
        val f = CrossPlatformImport.scheduleToFlat("windows", listOf(w(all, "11:00", "14:00"), w(all, "18:00", "22:00")))
        eq(f, CrossPlatformImport.Flat(false, null, null, false))
    }
    check("CrossPlatform: a weekdays-only window is not carried") {
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(listOf(1, 2, 3, 4, 5), "18:00", "23:00"))).carried, false)
    }
    check("CrossPlatform: always mode is exact and keeps a lone daily window's hours") {
        eq(CrossPlatformImport.scheduleToFlat("always", listOf(w(all, "20:00", "23:00"))),
            CrossPlatformImport.Flat(false, "20:00", "23:00", true))
        eq(CrossPlatformImport.scheduleToFlat("always", emptyList()), CrossPlatformImport.Flat(false, null, null, true))
    }
    check("CrossPlatform: windows that do not parse are dropped like core, leaving always") {
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(all, "25:00", "23:00"), null)),
            CrossPlatformImport.Flat(false, null, null, true))
    }
    check("CrossPlatform: out-of-range and duplicate days collapse like normalizeDays") {
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(listOf(0, 1, 2, 3, 4, 5, 6, 6, 9), "18:00", "23:00"))).carried, true)
        eq(CrossPlatformImport.scheduleToFlat("windows", listOf(w(listOf(9), "18:00", "23:00"))).enabled, true)
    }
    check("CrossPlatform: theme maps hex colours and clamps radius") {
        val m = CrossPlatformImport.themeColors("#101820", "rgb(1,2,3)", "#fff", null, 999.0)!!
        eq(m["bg"], "#101820"); eq(m["text"], "#fff"); eq(m["radius"], 48L)
        yes(!m.containsKey("panel") && !m.containsKey("accent"), "non-hex colours are dropped")
    }
    check("CrossPlatform: theme without a hex background is not carried") {
        eq(CrossPlatformImport.themeColors("rgb(1,2,3)", "#fff", "#000", "#123", 10.0), null)
        eq(CrossPlatformImport.themeColors(null, null, null, null, null), null)
    }
}

private fun unlockLatchTests() {
    val ok = { r: String -> r.startsWith("ok") }
    check("UnlockLatch: a second call returns the first grant without granting again") {
        val l = UnlockLatch(); var spent = 0
        val a = l.once(ok) { spent++; "ok1" }
        val b = l.once(ok) { spent++; "ok2" }
        eq(a, "ok1"); eq(b, "ok1"); eq(spent, 1, "passes spent")
    }
    check("UnlockLatch: a refusal is not latched and spends nothing") {
        val l = UnlockLatch(); var calls = 0
        eq(l.once(ok) { calls++; "no" }, "no")
        yes(!l.isGranted(), "refusal must not latch")
        eq(l.once(ok) { calls++; "ok" }, "ok")
        eq(l.once(ok) { calls++; "ok-again" }, "ok")
        eq(calls, 2, "grant attempts")
    }
    check("UnlockLatch: reset opens the latch for a new block event") {
        val l = UnlockLatch()
        l.once(ok) { "ok1" }; l.reset()
        eq(l.once(ok) { "ok2" }, "ok2")
    }
    check("UnlockLatch: snapshot/restore survives recreation") {
        val a = UnlockLatch(); a.once(ok) { "ok1" }
        val b = UnlockLatch(); b.restore(a.snapshot())
        var spent = 0
        eq(b.once(ok) { spent++; "ok2" }, "ok1"); eq(spent, 0, "passes spent")
        val c = UnlockLatch(); c.restore(null)
        yes(!c.isGranted(), "null snapshot restores nothing")
    }
}

private fun round21Tests() {
    check("boolOf default true fails closed: only a clear false turns it off") {
        for (raw in listOf<String?>(null, "1", "yes", "banana", "", "null", "true", "\"true\""))
            yes(boolOf(raw, true), "default true, raw=$raw")
        for (raw in listOf("false", "\"false\"", " FALSE ", "\" false\""))
            yes(!boolOf(raw, true), "default true, raw=$raw")
    }
    check("boolOf default false is strict: only a clear true turns it on") {
        for (raw in listOf("true", "\"true\"", " TRUE "))
            yes(boolOf(raw, false), "default false, raw=$raw")
        for (raw in listOf<String?>(null, "1", "yes", "false", "", "banana"))
            yes(!boolOf(raw, false), "default false, raw=$raw")
    }
    check("boolOf agrees with the shared JS table (test/helpers/bool-of-table.js) for both defaults") {
        val raws = listOf<String?>("1", "yes", "", "null", "banana", "0", "\"false\"", " FALSE ", "false", "\" false\"",
            "true", "\"true\"", " TRUE ", null)
        // expected: default true -> not "false"; default false -> only "true" (quotes/space/case ignored)
        val onTrue = listOf(true, true, true, true, true, true, false, false, false, false, true, true, true, true)
        val onFalse = listOf(false, false, false, false, false, false, false, false, false, false, true, true, true, false)
        raws.forEachIndexed { i, r ->
            eq(boolOf(r, true), onTrue[i], "default true, raw=$r")
            eq(boolOf(r, false), onFalse[i], "default false, raw=$r")
        }
    }
    check("UnlockRules.withinGrant cannot overflow and holds the 240 minute cap") {
        val now = 1_700_000_000_000L
        yes(!UnlockRules.withinGrant(Long.MAX_VALUE, -1L), "MAX expiry, now -1")
        yes(!UnlockRules.withinGrant(Long.MAX_VALUE, Long.MIN_VALUE), "MAX expiry, now MIN")
        yes(UnlockRules.withinGrant(now + 1, now), "now+1")
        yes(UnlockRules.withinGrant(now + UnlockRules.MAX_UNLOCK_MS, now), "exactly the cap")
        yes(!UnlockRules.withinGrant(now + UnlockRules.MAX_UNLOCK_MS + 1, now), "one over the cap")
        yes(!UnlockRules.withinGrant(now, now), "expiring this instant")
        yes(!UnlockRules.withinGrant(5L, Long.MAX_VALUE), "now = MAX")
        yes(!UnlockRules.withinGrant(Long.MAX_VALUE, Long.MAX_VALUE), "both MAX")
    }
    check("isUnlocked reads a hostile Long.MAX_VALUE expiry with a negative clock as locked") {
        yes(!UnlockRules.isUnlocked(Long.MAX_VALUE, -5L, null, "c1", 0L), "hostile record")
    }
    check("ForegroundRecheck.nextDelayMs ignores a hostile unlock expiry (both overloads)") {
        // No schedule: nothing to wait for.
        eq(ForegroundRecheck.nextDelayMs(Long.MAX_VALUE, -5L, false, "22:00", "06:00", 0, 0L), null, "minutes overload, no schedule")
        eq(ForegroundRecheck.nextDelayMs(Long.MAX_VALUE, -5L, false, "22:00", "06:00", java.time.ZoneOffset.UTC), null, "instant overload, no schedule")
        // With a schedule the delay is bounded by the schedule, never by the wrapped expiry.
        val max = ForegroundRecheck.MAX_DELAY_MS
        val a = ForegroundRecheck.nextDelayMs(Long.MAX_VALUE, -5L, true, "22:00", "06:00", 12 * 60, 0L)
        yes(a == null || a in ForegroundRecheck.MIN_DELAY_MS..max, "minutes overload bounded: $a")
        val b = ForegroundRecheck.nextDelayMs(Long.MAX_VALUE, -5L, true, "22:00", "06:00", java.time.ZoneOffset.UTC)
        yes(b == null || b in ForegroundRecheck.MIN_DELAY_MS..max, "instant overload bounded: $b")
    }
}

private fun backupCryptoTests() {
    // Vector produced by extension/backup.js exportEncrypted (see test/backup-encrypted.test.js).
    val fixture = "{\"format\":\"fitshield-backup-encrypted\",\"v\":1,\"kdf\":{\"name\":\"PBKDF2-SHA256\",\"iterations\":100000,\"salt\":\"AAECAwQFBgcICQoLDA0ODw==\"},\"cipher\":{\"name\":\"AES-GCM-256\",\"iv\":\"ZGVmZ2hpamtsbW5v\"},\"data\":\"L3zyIwwxmwhWxBz+iufjnvXB9BH4tCs=\"}"
    val salt = ByteArray(16) { it.toByte() }
    val iv = ByteArray(12) { (100 + it).toByte() }
    check("backup crypto: same inputs reproduce the extension envelope byte for byte") {
        yes(BackupCrypto.encrypt("{\"a\":1}", "correct horse", 100_000, salt, iv) == fixture, "envelope differs from the JS vector")
    }
    check("backup crypto: blank and lone-surrogate passphrases match the JS lists") {
        val blank = listOf(0x9, 0xD, 0x1C, 0x1F, 0x20, 0x85, 0xA0, 0x1680, 0x2000, 0x2007, 0x200A, 0x2028, 0x202F, 0x205F, 0x3000, 0xFEFF)
        val notBlank = listOf(0x0, 0x1B, 0x21, 0x180E, 0x200B, 0x2060, 0x3001, 0xFFFE)
        blank.forEach { yes(BackupCrypto.isBlankPassphrase(it.toChar().toString()), "U+" + it.toString(16) + " blank") }
        notBlank.forEach { yes(!BackupCrypto.isBlankPassphrase(it.toChar().toString()), "U+" + it.toString(16) + " not blank") }
        yes(BackupCrypto.hasLoneSurrogate("a\uD800b") && BackupCrypto.hasLoneSurrogate("\uDFFF") && BackupCrypto.hasLoneSurrogate("\uD800"), "lone")
        yes(!BackupCrypto.hasLoneSurrogate("a\uD83D\uDD10b"), "valid pair is fine")
    }
    check("backup crypto: round trip and wrong passphrase") {
        val enc = BackupCrypto.encrypt("{\"a\":1}", "pw one", 100_000, salt, iv)
        val b64 = java.util.Base64.getDecoder()
        val data = b64.decode(Regex("\"data\":\"([^\"]+)\"").find(enc)!!.groupValues[1])
        val env = BackupCrypto.Envelope(100_000, salt, iv, data)
        yes(BackupCrypto.decrypt(env, "pw one") == "{\"a\":1}", "round trip")
        val code = try { BackupCrypto.decrypt(env, "pw two"); "none" } catch (e: BackupCrypto.CryptoException) { e.code }
        yes(code == "wrongPassphraseOrCorrupt", "wrong passphrase code: $code")
    }
    check("backup crypto: a leading BOM is stripped once, as the extension does before detecting an envelope") {
        yes(BackupCrypto.stripBom("\uFEFF{\"format\":1}") == "{\"format\":1}", "BOM stripped")
        yes(BackupCrypto.stripBom("\uFEFF\uFEFFx") == "\uFEFFx", "only one BOM")
        yes(BackupCrypto.stripBom("{}") == "{}" && BackupCrypto.stripBom("") == "", "no BOM is unchanged")
    }
    check("backup crypto: header rules map an unknown version, KDF or cipher to unsupportedVersion") {
        yes(BackupCrypto.headerError(1.0, "PBKDF2-SHA256", "AES-GCM-256") == null, "known header")
        yes(BackupCrypto.headerError(2.0, "PBKDF2-SHA256", "AES-GCM-256") == "unsupportedVersion", "v2")
        yes(BackupCrypto.headerError(null, "PBKDF2-SHA256", "AES-GCM-256") == "unsupportedVersion", "missing v")
        yes(BackupCrypto.headerError(1.0, "scrypt", "AES-GCM-256") == "unsupportedVersion", "kdf")
        yes(BackupCrypto.headerError(1.0, "PBKDF2-SHA256", null) == "unsupportedVersion", "cipher")
    }
    check("backup crypto: passphraseError applies the blank then lone-surrogate rule before any derivation") {
        yes(BackupCrypto.passphraseError("   ") == "passphraseEmpty", "blank")
        yes(BackupCrypto.passphraseError("a\uD800") == "passphraseInvalid", "lone surrogate")
        yes(BackupCrypto.passphraseError("correct horse") == null, "fine")
    }
    check("backup crypto: an iteration count above the cap is refused before key derivation") {
        val env = BackupCrypto.Envelope(BackupCrypto.MAX_ITERATIONS + 1, salt, iv, ByteArray(32))
        val t0 = System.nanoTime()
        val code = try { BackupCrypto.decrypt(env, "pw"); "none" } catch (e: BackupCrypto.CryptoException) { e.code }
        yes(code == "invalidEnvelope", "code: $code")
        yes((System.nanoTime() - t0) < 2_000_000_000L, "must not spend time deriving a key")
    }
}

private fun statsHistoryTests() {
    val R = StatsHistoryRules
    fun row(day: String, vararg kv: Pair<String, Any?>) = HashMap<String, Any?>(mapOf(*kv)).also { it["day"] = day }
    check("history increment creates today's row with the four recorded events, no alternatives") {
        val h = R.increment(emptyList(), "2026-12-24", "interruptions")
        eq(h.size, 1, "rows")
        eq(h[0].counts.keys.toList(), listOf("interruptions", "left", "continued", "passesUsed"), "keys")
        eq(h[0].counts["interruptions"], 1L, "count")
        val h2 = R.increment(h, "2026-12-24", "left")
        eq(h2.size, 1, "same day merges"); eq(h2[0].counts["left"], 1L, "left")
        yes(!h2[0].counts.containsKey("alternativesViewed"), "alternatives stay absent")
    }
    check("history rolls over to a new day and keeps rows sorted") {
        var h = R.increment(emptyList(), "2026-12-24", "interruptions")
        h = R.increment(h, "2026-12-23", "interruptions")
        h = R.increment(h, "2026-12-25", "continued")
        eq(h.map { it.day }, listOf("2026-12-23", "2026-12-24", "2026-12-25"), "sorted")
    }
    check("history is capped at MAX_HISTORY_DAYS (70) and a stale day does not evict a real one") {
        eq(R.MAX_HISTORY_DAYS, 70, "cap")
        var h = emptyList<StatsHistoryRules.Row>()
        for (i in 0 until 80) h = R.increment(h, java.time.LocalDate.of(2026, 1, 1).plusDays(i.toLong()).toString(), "interruptions")
        eq(h.size, 70, "size"); eq(h.first().day, java.time.LocalDate.of(2026, 1, 1).plusDays(10).toString(), "oldest dropped")
        eq(R.increment(h, "2025-01-01", "left").map { it.day }, h.map { it.day }, "stale ignored")
    }
    check("history sanitize drops junk without wiping good rows") {
        eq(R.sanitize("nope").size, 0, "non-list")
        val raw = listOf(
            row("2026-12-24", "interruptions" to 3, "left" to -2, "continued" to Double.NaN, "passesUsed" to "4"),
            row("2026-13-45", "interruptions" to 9), row("bad", "left" to 1), "x", null,
            row("2026-12-24", "interruptions" to 2)
        )
        val s = R.sanitize(raw)
        eq(s.size, 1, "one valid day")
        eq(s[0].counts["interruptions"], 5L, "duplicates merge")
        eq(s[0].counts["passesUsed"], 4L, "numeric string")
        yes(!s[0].counts.containsKey("left") && !s[0].counts.containsKey("continued"), "negative and NaN dropped")
        eq(R.sanitize(List(100) { row(java.time.LocalDate.of(2026, 1, 1).plusDays(it.toLong()).toString(), "left" to 1) }).size, 70, "cap")
    }
    check("history day key follows the device zone across a DST day") {
        val ny = java.time.ZoneId.of("America/New_York")
        val start = java.time.LocalDate.of(2026, 3, 8).atStartOfDay(ny)
        eq(R.dayKey(start.toInstant().toEpochMilli(), ny), "2026-03-08", "midnight")
        eq(R.dayKey(start.plusHours(23).toInstant().toEpochMilli() - 1, ny), "2026-03-08", "last ms of the 23 hour day")
        eq(R.dayKey(start.plusHours(23).toInstant().toEpochMilli(), ny), "2026-03-09", "next day")
        val fall = java.time.LocalDate.of(2026, 11, 1).atStartOfDay(ny)
        eq(R.dayKey(fall.plusHours(24).toInstant().toEpochMilli(), ny), "2026-11-01", "25 hour day still the 1st")
    }
    check("history keeps future rows on write; only the read filter excludes them") {
        val raw = listOf(row("2026-12-24", "left" to 1), row("2026-12-26", "left" to 2), row("2099-01-01", "left" to 9))
        eq(R.sanitize(raw, "2026-12-25").map { it.day }, listOf("2026-12-24", "2026-12-26"), "read filter drops far future")
        eq(R.sanitize(raw).size, 3, "write-side sanitize keeps all")
        var h = emptyList<StatsHistoryRules.Row>()
        for (i in 0 until 5) h = R.increment(h, java.time.LocalDate.of(2026, 6, 1).plusDays(i.toLong()).toString(), "interruptions")
        val back = R.increment(h, "2025-06-01", "left")
        yes(h.all { r -> back.any { it.day == r.day } }, "backward clock jump deletes nothing")
        eq(back.size, 6, "new row added")
    }
    check("incrementAll bumps several fields of one row at once") {
        val h = R.incrementAll(emptyList(), "2026-12-24", listOf("continued", "passesUsed"))
        eq(h.size, 1, "rows"); eq(h[0].counts["continued"], 1L, "continued"); eq(h[0].counts["passesUsed"], 1L, "passesUsed")
    }
}

private fun importCapsTests() {
    check("an import list reports every entry the schema did not keep") {
        yes(!SettingsRules.dropsEntries(listOf("a", "b", "a", "", null), setOf("a", "b")), "repeats, blanks and nulls lose nothing")
        yes(SettingsRules.dropsEntries(listOf("a", "b"), setOf("a")), "past the cap")
        yes(SettingsRules.dropsEntries(listOf("a", 7), setOf("a")), "a non-string is dropped")
        yes(SettingsRules.dropsEntries(listOf("x"), emptySet()), "nothing usable")
    }
    check("parked lists are joined, stored entries first, each once") {
        eq(SettingsRules.union(listOf(listOf("old", "both"), listOf("both", "new"))) { it }, listOf("old", "both", "new"), "union")
        eq(SettingsRules.union(listOf(listOf("kept"), emptyList())) { it }, listOf("kept"), "a file without the list keeps the stored one")
    }
    check("legacy bounds cannot be reached by a file under the import cap") {
        val l = SettingsRules.LEGACY_LIMITS
        yes(l.nodes >= BackupSizes.MAX_ENCRYPTED_IMPORT_BYTES / 2, "a value takes at least two bytes")
        yes(l.string >= BackupSizes.MAX_IMPORT_BYTES, "a string is no longer than the file")
        yes(l.depth > 12, "deeper than the extension's scrub keeps")
    }
    check("the custom alternative cap is the engine's") {
        eq(CrossPlatformImport.MAX_CUSTOM_ALTERNATIVES, 60, "CUSTOM_LIMITS.total")
    }
}

fun main() {
    println("TAP version 13")
    passLimitTests()
    passLimitChangeTests()
    unlockTests()
    unlockLatchTests()
    settingsTests()
    scheduleTests()
    crossPlatformTests()
    foregroundRecheckTests()
    ownWindowAndAnchoredRecheckTests()
    breakerFixTests()
    round21Tests()
    backupCryptoTests()
    statsHistoryTests()
    importCapsTests()
    parityTests()
    println("1..$total")
    println("# tests $total")
    println("# pass ${total - failures}")
    println("# fail $failures")
    if (failures > 0) exitProcess(1)
}
