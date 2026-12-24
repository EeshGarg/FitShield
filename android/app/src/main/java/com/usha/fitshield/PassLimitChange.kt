package com.usha.fitshield

import android.content.SharedPreferences
import org.json.JSONObject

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
    private const val MAX_AHEAD_MS = 49L * 60L * 60_000L

    /** Keys whose page writes are routed through [apply]. */
    val LIMIT_KEYS: Set<String> = setOf(KEY_LIMIT, KEY_COOLDOWN)

    data class Pending(val limit: Int, val cooldown: Int, val effectiveAt: Long)

    data class State(val limit: Int, val cooldown: Int, val pending: Pending?)

    /** Is [next] a looser daily limit than [cur]? 0 is "no limit", the loosest. */
    fun limitLooser(cur: Int, next: Int): Boolean = cur > 0 && (next == 0 || next > cur)

    /** Anything unusable (null, malformed, missing a field) reads as no pending change. */
    fun parsePending(raw: String?, now: Long): Pending? {
        if (raw == null) return null
        return try {
            val o = JSONObject(raw)
            val l = o.opt(KEY_LIMIT)
            val c = o.opt(KEY_COOLDOWN)
            if (l !is Number || c !is Number) return null
            val at = (o.opt("effectiveAt") as? Number)?.toLong() ?: 0L
            val next = PassLimit.localMidnight(now, 1)
            Pending(
                PassLimit.clamp(l.toInt(), PassLimit.MAX_DAILY_LIMIT),
                PassLimit.clamp(c.toInt(), PassLimit.MAX_COOLDOWN_MINUTES),
                if (at > 0L && at <= now + MAX_AHEAD_MS) at else next
            )
        } catch (e: Exception) { null }
    }

    fun encode(p: Pending): String =
        JSONObject().put(KEY_LIMIT, p.limit).put(KEY_COOLDOWN, p.cooldown).put("effectiveAt", p.effectiveAt).toString()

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
        var limit = state.limit
        var cooldown = state.cooldown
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

    private fun readInt(p: SharedPreferences, key: String): Int {
        val raw = p.getString(key, null)?.trim('"') ?: return 0
        return PassLimit.clamp(raw.toDoubleOrNull()?.toInt() ?: 0, if (key == KEY_LIMIT) PassLimit.MAX_DAILY_LIMIT else PassLimit.MAX_COOLDOWN_MINUTES)
    }

    fun read(p: SharedPreferences, now: Long): State =
        State(readInt(p, KEY_LIMIT), readInt(p, KEY_COOLDOWN), parsePending(p.getString(KEY_PENDING, null), now))

    private fun write(editor: SharedPreferences.Editor, state: State) {
        editor.putString(KEY_LIMIT, state.limit.toString())
        editor.putString(KEY_COOLDOWN, state.cooldown.toString())
        if (state.pending != null) editor.putString(KEY_PENDING, encode(state.pending)) else editor.remove(KEY_PENDING)
    }

    /**
     * The limits in force, with a due pending change applied (and stored). Cheap and
     * idempotent: nothing is written unless a change came due.
     */
    @Synchronized
    fun effective(p: SharedPreferences, now: Long): State {
        val state = read(p, now)
        val settled = settle(state, now)
        if (settled !== state) {
            val e = p.edit()
            write(e, settled)
            e.apply()
        }
        return settled
    }

    /**
     * Route a write of [KEY_LIMIT] and/or [KEY_COOLDOWN] (JSON text such as "3")
     * through the rule, into [editor]. Returns false when a value is not a number,
     * in which case nothing is written.
     */
    @Synchronized
    fun apply(p: SharedPreferences, editor: SharedPreferences.Editor, limitRaw: String?, cooldownRaw: String?, now: Long): Boolean {
        fun num(raw: String?): Int? = raw?.trim()?.trim('"')?.toDoubleOrNull()?.takeIf { it.isFinite() }?.toInt()
        val reqLimit = num(limitRaw)
        val reqCooldown = num(cooldownRaw)
        if ((limitRaw != null && reqLimit == null) || (cooldownRaw != null && reqCooldown == null)) return false
        val state = settle(read(p, now), now)
        write(editor, request(state, reqLimit, reqCooldown, now))
        return true
    }
}
