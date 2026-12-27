package com.usha.fitshield

import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/*
 * The parts of [PassLimit] and [PassLimitChange] that need Android or org.json:
 * decoding stored text and reading and writing SharedPreferences. They are
 * extension functions so every call site (`PassLimit.parse(...)`,
 * `PassLimitChange.effective(...)`) reads exactly as before, while the decision
 * logic stays in PassLimit.kt and PassLimitChange.kt, which import nothing from
 * Android and are executed by the :logic:logicTest task.
 */

/** The stored ledger, tolerant of anything: unreadable text is an empty ledger. */
fun PassLimit.parse(raw: String?): List<Long> {
    if (raw == null) return emptyList()
    return try {
        val arr = JSONArray(raw)
        parseValues((0 until arr.length()).map { arr.opt(it) })
    } catch (e: Exception) { emptyList() }
}

/** Anything unusable (null, malformed, missing a field) reads as no pending change. */
fun PassLimitChange.parsePending(raw: String?, now: Long): PassLimitChange.Pending? {
    if (raw == null) return null
    return try {
        val o = JSONObject(raw)
        pendingFrom(o.opt(KEY_LIMIT), o.opt(KEY_COOLDOWN), o.opt("effectiveAt"), now)
    } catch (e: Exception) { null }
}

fun PassLimitChange.encode(p: PassLimitChange.Pending): String =
    JSONObject().put(KEY_LIMIT, p.limit).put(KEY_COOLDOWN, p.cooldown).put("effectiveAt", p.effectiveAt).toString()

fun PassLimitChange.read(p: SharedPreferences, now: Long): PassLimitChange.State =
    PassLimitChange.State(
        storedInt(p.getString(KEY_LIMIT, null), PassLimit.MAX_DAILY_LIMIT),
        storedInt(p.getString(KEY_COOLDOWN, null), PassLimit.MAX_COOLDOWN_MINUTES),
        parsePending(p.getString(KEY_PENDING, null), now)
    )

private fun PassLimitChange.write(editor: SharedPreferences.Editor, state: PassLimitChange.State) {
    editor.putString(KEY_LIMIT, state.limit.toString())
    editor.putString(KEY_COOLDOWN, state.cooldown.toString())
    if (state.pending != null) editor.putString(KEY_PENDING, encode(state.pending)) else editor.remove(KEY_PENDING)
}

/**
 * The limits in force, with a due pending change applied (and stored). Cheap and
 * idempotent: nothing is written unless a change came due.
 */
fun PassLimitChange.effective(p: SharedPreferences, now: Long): PassLimitChange.State = synchronized(this) {
    val state = read(p, now)
    val settled = settle(state, now)
    if (settled !== state) {
        val e = p.edit()
        write(e, settled)
        e.apply()
    }
    settled
}

/**
 * Route a write of [PassLimitChange.KEY_LIMIT] and/or [PassLimitChange.KEY_COOLDOWN]
 * (JSON text such as "3") through the rule, into [editor]. Returns false when a value
 * is not a number, in which case nothing is written.
 */
fun PassLimitChange.apply(p: SharedPreferences, editor: SharedPreferences.Editor, limitRaw: String?, cooldownRaw: String?, now: Long): Boolean =
    synchronized(this) {
        val next = applyRaw(read(p, now), limitRaw, cooldownRaw, now) ?: return@synchronized false
        write(editor, next)
        true
    }
