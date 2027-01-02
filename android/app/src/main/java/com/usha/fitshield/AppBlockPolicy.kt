package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject

/**
 * Decides whether a blocked app should be intervened on *right now*, from the
 * SAME SharedPreferences ("fitshield") the web UI writes through android-shim.js.
 * Keeps the AccessibilityService free of policy so the rules live in one place.
 *
 * Values are stored by the web shim as JSON (bool → "true"/"false", numbers →
 * "5", strings → "\"18:00\""), so reads strip the JSON quoting.
 */
object AppBlockPolicy {

    private const val PREFS = "fitshield"
    private const val KEY_UNLOCKS = "appUnlocks"          // { brandId: expiryEpochMs }
    /**
     * Monotonic companion to [KEY_UNLOCKS]: { brandId: { e: expiryEpochMs,
     * a: elapsedRealtime at grant, b: boot id, d: granted duration ms } }.
     * Device-local like KEY_UNLOCKS (never exported or imported, never page-writable):
     * the anchor means nothing on another device or after a reboot.
     */
    internal const val KEY_UNLOCK_ANCHORS = "appUnlockAnchors"
    /**
     * When temporary unlocks were granted on THIS device (a JSON array of epoch
     * ms), for the opt-in daily limit and cooldown ([PassLimit]). One counter
     * across every app, not one per brand: the limit exists so a person cannot
     * unlock their way to an order, and a per-brand count would let them switch
     * brands instead. Separate from the extension's ledger on purpose: the two
     * run on different devices, so a shared count would have nothing to sync it.
     * Device-local like KEY_UNLOCKS (never exported or imported, never page-writable).
     * Written only while a limit or cooldown is set.
     */
    internal const val KEY_UNLOCK_LEDGER = "appUnlockLedger"
    /** Brands the user switched to "Allowed". */
    private const val KEY_ALLOW_BRANDS = "appAllowBrands"          // [ brandId, … ]

    fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    // ---- reads ---------------------------------------------------------------

    private fun bool(p: SharedPreferences, key: String, def: Boolean): Boolean {
        val raw = p.getString(key, null) ?: return def
        // Fail closed: a default-true key is off only for a clear "false" (see boolOf).
        return boolOf(raw, def)
    }

    private fun str(p: SharedPreferences, key: String, def: String): String {
        val raw = p.getString(key, null) ?: return def
        return raw.trim('"')
    }

    private fun int(p: SharedPreferences, key: String, def: Int): Int {
        val raw = p.getString(key, null)?.trim('"') ?: return def
        return raw.toDoubleOrNull()?.toInt() ?: def
    }

    /**
     * App blocking is ON by default, like every category below it.
     *
     * It used to default false, which made "turn FitShield on" a half-measure:
     * sites were filtered and the DoorDash app still opened, because a second
     * switch nobody had been shown was still off. Every `appBlock*` category
     * already defaulted true, so the master switch was the only thing in this
     * file that did not — and the effect of that one `false` was that the
     * feature appeared not to work at all.
     *
     * Defaulting it true grants nothing on its own. App blocking cannot act
     * without the AccessibilityService, which only the user can turn on in
     * system settings, after the disclosure in index.html. This decides what
     * happens once they have: it works, rather than silently not.
     */
    fun isEnabled(context: Context): Boolean = bool(prefs(context), "appBlockingEnabled", true)

    /** Minutes a temporary unlock lasts (reuses the extension's pass duration). */
    fun unlockMinutes(context: Context): Int =
        int(prefs(context), "appUnlockMinutes", int(prefs(context), "passDurationMinutes", 5)).coerceIn(1, 240)

    /** `passDailyLimit`: unlocks per local day, 0 = off (default), 1-20. */
    fun dailyLimit(context: Context): Int =
        PassLimitChange.effective(prefs(context), System.currentTimeMillis()).limit

    /** `passCooldownMinutes`: least time between unlocks, 0 = off (default), up to 240. */
    fun cooldownMinutes(context: Context): Int =
        PassLimitChange.effective(prefs(context), System.currentTimeMillis()).cooldown

    /** Whether an unlock would be allowed right now, and what to show. Read-only. */
    fun unlockGate(context: Context): PassLimit.Verdict = PassLimit.evaluate(
        PassLimit.parse(prefs(context).getString(KEY_UNLOCK_LEDGER, null)),
        dailyLimit(context), cooldownMinutes(context), System.currentTimeMillis()
    )

    /**
     * One branch per APP GROUPING, matching the pills in web/index.html, the
     * `CATS` map in web/app.js and APP_CATEGORIES in
     * tools/generate-android-packages.js. All four are held to each other by
     * test/android-controls.test.js, in both directions:
     *
     *  - a grouping with no pill would fall to `else -> true` and be blocked with
     *    no way for the user to turn it off;
     *  - a pill with no packages is a control that does nothing.
     *
     * `convenience` was the second kind. It had a pill, a key and a branch here,
     * and no blocklist row is `convenience`, so nothing could ever reach it.
     */
    private fun categoryEnabled(p: SharedPreferences, category: String): Boolean = when (category) {
        "delivery" -> bool(p, "appBlockDelivery", true)
        "fast_food" -> bool(p, "appBlockFastFood", true)
        "restaurant" -> bool(p, "appBlockRestaurant", true)
        "grocery" -> bool(p, "appBlockGrocery", true)
        "coffee" -> bool(p, "appBlockCoffee", true)
        "dessert" -> bool(p, "appBlockDessert", true)
        "meal_kit" -> bool(p, "appBlockMealKit", true)
        else -> true
    }

    /** True only during the scheduled window when scheduling is on; always true
     *  otherwise. The arithmetic is [Schedule], which the suite can execute. */
    private fun withinSchedule(p: SharedPreferences): Boolean = Schedule.withinWindowAt(
        bool(p, "scheduleEnabled", false),
        str(p, "scheduleStart", "18:00"),
        str(p, "scheduleEnd", "23:00"),
        System.currentTimeMillis(),
        java.time.ZoneId.systemDefault()
    )

    // ---- temporary unlock ----------------------------------------------------

    private fun unlocks(p: SharedPreferences): JSONObject = try {
        JSONObject(p.getString(KEY_UNLOCKS, "{}") ?: "{}")
    } catch (e: Exception) { JSONObject() }

    /**
     * Identifies the current boot. BOOT_COUNT (API 24+, minSdk is 26) when
     * readable; otherwise the wall time at boot rounded to the minute, which a
     * wall-clock step also changes, so the fallback fails toward the wall check.
     */
    private fun bootId(context: Context): String {
        val count = try {
            Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
        } catch (e: Exception) { -1 }
        return UnlockRules.bootIdOf(count, System.currentTimeMillis(), SystemClock.elapsedRealtime())
    }

    private fun anchors(p: SharedPreferences): JSONObject = try {
        JSONObject(p.getString(KEY_UNLOCK_ANCHORS, "{}") ?: "{}")
    } catch (e: Exception) { JSONObject() }

    fun isUnlocked(context: Context, brandId: String): Boolean {
        val expiry = unlockExpiry(context, brandId)
        // The rule (240-minute cap, same-boot monotonic check, legacy fallback) is
        // UnlockRules.isUnlocked; this only reads the stored record and the clocks.
        val anchor = unlockAnchor(context, brandId)
        return UnlockRules.isUnlocked(expiry, System.currentTimeMillis(), anchor, bootId(context), SystemClock.elapsedRealtime())
    }

    /** The stored monotonic record for [brandId]'s unlock, or null when it has none. */
    private fun unlockAnchor(context: Context, brandId: String): UnlockRules.Anchor? =
        anchors(prefs(context)).optJSONObject(brandId)?.let {
            UnlockRules.Anchor(it.optLong("e", -1L), it.optLong("a", -1L), it.optString("b", ""), it.optLong("d", 0L))
        }

    /**
     * Milliseconds until the foreground [brand] should be evaluated again (its unlock
     * ending, or the schedule window opening), or null when nothing is pending.
     * The arithmetic is [ForegroundRecheck].
     */
    fun recheckDelayMs(context: Context, brand: PackageBlocklist.Brand): Long? {
        val p = prefs(context)
        val now = System.currentTimeMillis()
        val expiry = unlockExpiry(context, brand.brandId)
        val remaining = expiry?.let {
            UnlockRules.remainingMs(it, now, unlockAnchor(context, brand.brandId), bootId(context), SystemClock.elapsedRealtime())
        }
        return ForegroundRecheck.nextDelayMs(
            expiry, now,
            bool(p, "scheduleEnabled", false), str(p, "scheduleStart", "18:00"), str(p, "scheduleEnd", "23:00"),
            java.time.ZoneId.systemDefault(), remaining)
    }

    /** When [brandId]'s temporary unlock expires, or null when it has none. */
    private fun unlockExpiry(context: Context, brandId: String): Long? {
        val expiry = unlocks(prefs(context)).optLong(brandId, 0L)
        return if (expiry > 0L) expiry else null
    }

    // Per-app "always allow" list (brandIds the user has opted out of blocking).
    private fun allowedBrands(p: SharedPreferences): Set<String> {
        return try {
            val arr = org.json.JSONArray(p.getString(KEY_ALLOW_BRANDS, "[]") ?: "[]")
            (0 until arr.length()).map { arr.getString(it) }.toSet()
        } catch (e: Exception) { emptySet() }
    }

    /**
     * Record a temporary unlock for [brandId] lasting [minutes], unless the opt-in
     * daily limit or cooldown refuses it. The check and the ledger write share the
     * lock with the grant, so two unlocks cannot both slip under the limit. The
     * returned verdict is not ok when nothing was granted. Ending an unlock early
     * never touches the ledger, so it never refunds the count.
     */
    fun unlock(context: Context, brandId: String, minutes: Int): PassLimit.Verdict {
        val p = prefs(context)
        return synchronized(this) {
            val now = System.currentTimeMillis()
            val limit = dailyLimit(context)
            val cooldown = cooldownMinutes(context)
            val ledger = PassLimit.parse(p.getString(KEY_UNLOCK_LEDGER, null))
            val verdict = PassLimit.evaluate(ledger, limit, cooldown, now)
            if (!verdict.ok) return@synchronized verdict
            val obj = unlocks(p)
            // prune expired entries so the map does not grow unbounded
            val pruned = JSONObject()
            obj.keys().forEach { k -> if (obj.optLong(k, 0L) > now) pruned.put(k, obj.optLong(k, 0L)) }
            val duration = UnlockRules.clampMinutes(minutes) * 60_000L
            val expiry = now + duration
            pruned.put(brandId, expiry)
            // Keep an anchor only for entries that survived pruning.
            val oldAnchors = anchors(p)
            val newAnchors = JSONObject()
            pruned.keys().forEach { k ->
                if (k != brandId) oldAnchors.optJSONObject(k)?.let { newAnchors.put(k, it) }
            }
            newAnchors.put(brandId, JSONObject()
                .put("e", expiry)
                .put("a", SystemClock.elapsedRealtime())
                .put("b", bootId(context))
                .put("d", duration))
            val edit = p.edit()
                .putString(KEY_UNLOCKS, pruned.toString())
                .putString(KEY_UNLOCK_ANCHORS, newAnchors.toString())
            // A pending loosening counts too: the limit is still in force until it lands.
            if (limit > 0 || cooldown > 0 || PassLimitChange.read(p, now).pending != null) {
                edit.putString(KEY_UNLOCK_LEDGER, JSONArray(PassLimit.append(ledger, now)).toString())
            }
            edit.apply()
            PassLimit.evaluate(PassLimit.append(ledger, now), limit, cooldown, now).let {
                // The grant itself succeeded; report the state AFTER it for display.
                PassLimit.Verdict(true, "", 0L, 0L, it.used, it.left, it.nextAt)
            }
        }
    }

    /** The full decision: should FitShield intervene on this brand right now? */
    fun shouldBlock(context: Context, brand: PackageBlocklist.Brand): Boolean {
        val p = prefs(context)
        // Same default as isEnabled() above, and it has to stay the same: these
        // two disagreeing would mean the UI reporting app blocking as on while
        // this returned false for every app.
        if (!bool(p, "appBlockingEnabled", true)) return false
        if (allowedBrands(p).contains(brand.brandId)) return false   // per-app opt-out
        if (!categoryEnabled(p, brand.category)) return false
        if (!withinSchedule(p)) return false
        if (isUnlocked(context, brand.brandId)) return false
        return true
    }
}
