package com.usha.fitshield

/**
 * "Tighten now, loosen at the next local midnight" for the pass limit and
 * cooldown, with the same rule and the same `passLimitPending` shape as the
 * extension (`resolvePassLimits` in extension/fitshield-core.js).
 *
 * A change that makes either setting STRICTER (a higher cooldown, a lower
 * non-zero daily limit, or a limit where there was none) applies at once. One
 * that LOOSENS it (lower cooldown, higher limit, no limit) is held as
 * `passLimitPending` = {"passDailyLimit":n,"passCooldownMinutes":n,"effectiveAt":ms}
 * and applies at the first read at or after `effectiveAt`. A stricter value for a
 * field replaces that field's pending value. Without this, setting the limit to 0,
 * taking unlimited unlocks and setting it back was a way past the limit.
 *
 * The settings page cannot write [KEY_PENDING] ([WebAppBridge.isPageProtected]);
 * its writes of the two limit keys are routed here by `storageSet`, and an
 * imported file goes through the same call. The stored `passDailyLimit` and
 * `passCooldownMinutes` are therefore always the values in force.
 *
 * Residual limit, stated plainly: moving the clock FORWARD past `effectiveAt`
 * applies a pending change early, exactly as it starts a new day for the ledger.
 */
object PassLimitChange {

    const val KEY_PENDING = "passLimitPending"
    const val KEY_LIMIT = "passDailyLimit"
    const val KEY_COOLDOWN = "passCooldownMinutes"
    internal const val MAX_AHEAD_MS = 49L * 60L * 60_000L

    /** Keys whose page writes are routed through [apply]. */
    val LIMIT_KEYS: Set<String> = setOf(KEY_LIMIT, KEY_COOLDOWN)

    data class Pending(val limit: Int, val cooldown: Int, val effectiveAt: Long)

    data class State(val limit: Int, val cooldown: Int, val pending: Pending?)

    /** Is [next] a looser daily limit than [cur]? 0 is "no limit", the loosest. */
    fun limitLooser(cur: Int, next: Int): Boolean = cur > 0 && (next == 0 || next > cur)

    /**
     * The pending change from already-decoded JSON values. Anything unusable (a
     * non-number limit or cooldown) reads as no pending change; a missing or
     * implausible `effectiveAt` (not positive, or more than 49 hours ahead, which
     * a corrupt or hostile value could use to defer a change for years) becomes the
     * next local midnight. The text form is `PassLimitChange.parsePending` in
     * PassLimitStore.kt.
     */
    fun pendingFrom(l: Any?, c: Any?, effectiveAt: Any?, now: Long): Pending? {
        if (l !is Number || c !is Number) return null
        // Judged in the Double domain and floored afterwards, as core's
        // normalizePassLimitPending does: 0.5 is positive (floors to 0, already due),
        // where Number.toLong() first would read it as 0 = missing.
        val raw = (effectiveAt as? Number)?.toDouble()
        val next = PassLimit.localMidnight(now, 1)
        val at = if (raw != null && raw > 0.0 && raw <= (now + MAX_AHEAD_MS).toDouble()) Math.floor(raw).toLong() else next
        return Pending(
            clampNumber(l, PassLimit.MAX_DAILY_LIMIT),
            clampNumber(c, PassLimit.MAX_COOLDOWN_MINUTES),
            at
        )
    }

    /**
     * [n] clamped to 0..[max] in the Double domain, as core's resolvePassLimits does.
     * Number.toInt() on a Long wraps (4294967296 -> 0, which would switch the limit
     * off); NaN reads as 0.
     */
    fun clampNumber(n: Number, max: Int): Int = n.toDouble().coerceIn(0.0, max.toDouble()).toInt()

    /** A stored value (JSON text, maybe quoted) as a clamped int; anything unusable is 0 (off). */
    fun storedInt(raw: String?, max: Int): Int {
        val t = raw?.trim('"') ?: return 0
        // NaN and the infinities read as 0 (off), as core's parseInt-then-fallback does.
        return PassLimit.clamp(t.toDoubleOrNull()?.takeIf { it.isFinite() }?.toInt() ?: 0, max)
    }

    /** A requested value as an int, or null when it is not a finite number. */
    fun requestedInt(raw: String?): Int? =
        raw?.trim()?.trim('"')?.toDoubleOrNull()?.takeIf { it.isFinite() }?.toInt()

    /** A pending change that has come due becomes the values in force. */
    fun settle(state: State, now: Long): State {
        val p = state.pending ?: return state
        return if (p.effectiveAt <= now) State(p.limit, p.cooldown, null) else state
    }

    /**
     * Apply a request. A null field was not requested and is left alone (its pending
     * value too). A requested field equal to the one in force cancels that field's
     * pending change; stricter replaces it; looser is held.
     */
    fun request(state: State, reqLimit: Int?, reqCooldown: Int?, now: Long): State {
        // The values in force are clamped like core's passLimitPair: an out-of-range
        // stored value (21) is read as its clamp (20), not carried through.
        var limit = PassLimit.clamp(state.limit, PassLimit.MAX_DAILY_LIMIT)
        var cooldown = PassLimit.clamp(state.cooldown, PassLimit.MAX_COOLDOWN_MINUTES)
        var heldLimit = state.pending?.limit
        var heldCooldown = state.pending?.cooldown
        val at = state.pending?.effectiveAt ?: PassLimit.localMidnight(now, 1)

        if (reqLimit != null) {
            val r = PassLimit.clamp(reqLimit, PassLimit.MAX_DAILY_LIMIT)
            if (limitLooser(limit, r)) {
                heldLimit = r
                if (heldCooldown == null) heldCooldown = cooldown
            } else {
                limit = r
                if (heldLimit != null) heldLimit = r
            }
        }
        if (reqCooldown != null) {
            val r = PassLimit.clamp(reqCooldown, PassLimit.MAX_COOLDOWN_MINUTES)
            if (r < cooldown) {
                heldCooldown = r
                if (heldLimit == null) heldLimit = limit
            } else {
                cooldown = r
                if (heldCooldown != null) heldCooldown = r
            }
        }

        val pending = if (heldLimit != null && heldCooldown != null &&
            (heldLimit != limit || heldCooldown != cooldown)) Pending(heldLimit, heldCooldown, at) else null
        return State(limit, cooldown, pending)
    }

    /**
     * A write of the two limit keys as raw JSON text (null = not requested), applied
     * to [state]: a due pending change settles first, then the request. Null when a
     * requested value is not a number, in which case nothing may be written.
     */
    fun applyRaw(state: State, limitRaw: String?, cooldownRaw: String?, now: Long): State? {
        val reqLimit = requestedInt(limitRaw)
        val reqCooldown = requestedInt(cooldownRaw)
        if ((limitRaw != null && reqLimit == null) || (cooldownRaw != null && reqCooldown == null)) return null
        return request(settle(state, now), reqLimit, reqCooldown, now)
    }
}
