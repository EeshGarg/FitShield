package com.usha.fitshield

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Backup import is hostile input: every field must pass the one canonical table
 * in [SettingsSchema]. Run: `./gradlew connectedAndroidTest`.
 */
@RunWith(AndroidJUnit4::class)
class SettingsSchemaTest {

    @Test
    fun consentAndDeviceLocalKeysAreNeverImportable() {
        assertFalse(SettingsSchema.isKnown(WebAppBridge.ACCESSIBILITY_CONSENT_KEY))
        assertNull(SettingsSchema.sanitize(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, "\"2026-01-01\""))
        for (k in SettingsJson.DEVICE_LOCAL_KEYS) assertNull(k, SettingsSchema.sanitize(k, true))
    }

    @Test
    fun unknownKeysAreDropped() {
        assertNull(SettingsSchema.sanitize("somethingElse", true))
        assertNull(SettingsSchema.sanitize("__proto__", JSONObject()))
    }

    @Test
    fun wrongTypesAreRejectedPerKey() {
        assertNull(SettingsSchema.sanitize("enabled", "true"))
        assertNull(SettingsSchema.sanitize("timerSeconds", "60"))
        assertNull(SettingsSchema.sanitize("timerSeconds", JSONObject()))
        assertNull(SettingsSchema.sanitize("appAllowBrands", "dominos"))
        assertNull(SettingsSchema.sanitize("themeMode", 3))
        assertNull(SettingsSchema.sanitize("themeMode", "neon"))
        assertNull(SettingsSchema.sanitize("scheduleStart", "25:99"))
        assertNull(SettingsSchema.sanitize("stats", JSONArray()))
        assertNull(SettingsSchema.sanitize("enabled", JSONObject.NULL))
    }

    @Test
    fun numbersAreClampedAndMustBeFinite() {
        assertEquals(900L, SettingsSchema.sanitize("timerSeconds", 1_000_000))
        assertEquals(10L, SettingsSchema.sanitize("timerSeconds", -5))
        assertEquals(240L, SettingsSchema.sanitize("appUnlockMinutes", 9999.4))
        assertNull(SettingsSchema.sanitize("timerSeconds", Double.NaN))
        assertNull(SettingsSchema.sanitize("avgMealCost", Double.POSITIVE_INFINITY))
        assertEquals(0.0, SettingsSchema.sanitize("avgMealCost", -3.0))
    }

    @Test
    fun stringsAndListsAreBounded() {
        assertNull(SettingsSchema.sanitize("currency", "x".repeat(500)))
        assertEquals("USD", SettingsSchema.sanitize("currency", "USD"))
        val big = JSONArray().also { a -> repeat(100_000) { a.put("brand$it") } }
        val out = SettingsSchema.sanitize("appAllowBrands", big) as JSONArray
        assertEquals(2_000, out.length())
        val mixed = JSONArray().put("ok").put(7).put(JSONObject()).put("")
            .put("y".repeat(500))
        val cleaned = SettingsSchema.sanitize("appAllowBrands", mixed) as JSONArray
        assertEquals(1, cleaned.length())
        assertEquals("ok", cleaned.getString(0))
    }

    @Test
    fun nestedStructuresAreDepthAndPollutionChecked() {
        var deep: Any = JSONObject().put("x", 1)
        repeat(20) { deep = JSONObject().put("n", deep) }
        assertNull(SettingsSchema.sanitize("stats", deep))
        val polluted = JSONObject("{\"totals\":{\"a\":1},\"__proto__\":{\"x\":1}}")
        val clean = SettingsSchema.sanitize("stats", polluted) as JSONObject
        assertFalse(clean.has("__proto__"))
        assertTrue(clean.has("totals"))
    }

    @Test
    fun countMapsAndThemeColorsAreValidated() {
        val m = JSONObject().put("a.com", 3).put("b.com", -9).put("c.com", "x")
        val out = SettingsSchema.sanitize("blockedByDomain", m) as JSONObject
        assertEquals(3L, out.getLong("a.com"))
        assertEquals(0L, out.getLong("b.com"))
        assertFalse(out.has("c.com"))
        val colors = JSONObject().put("bg", "#112233").put("text", "javascript:1").put("radius", 999)
        val c = SettingsSchema.sanitize("themeColors", colors) as JSONObject
        assertEquals("#112233", c.getString("bg"))
        assertFalse(c.has("text"))
        assertEquals(48L, c.getLong("radius"))
        assertNull(SettingsSchema.sanitize("themeColors", JSONObject().put("bg", "red")))
    }

    @Test
    fun validValuesPassThrough() {
        assertEquals(true, SettingsSchema.sanitize("appBlockingEnabled", true))
        assertEquals("dark", SettingsSchema.sanitize("themeMode", "dark"))
        assertEquals("18:00", SettingsSchema.sanitize("scheduleStart", "18:00"))
        assertNotNull(SettingsSchema.sanitize("schedule", JSONObject("{\"mode\":\"always\",\"windows\":[]}")))
    }

    @Test
    fun hostileCharactersAreRemovedFromListsKeysAndTrees() {
        val list = JSONArray().put("ok").put("a\u0000b").put("x\u202Ey").put("fine")
        val out = SettingsSchema.sanitize("pantry", list) as JSONArray
        assertEquals(2, out.length())
        assertNull(SettingsSchema.sanitize("theme", "a\u202Eb"))
        val counts = SettingsSchema.sanitize("blockedByDomain", JSONObject().put("a\u0000.com", 1).put("b.com", 2)) as JSONObject
        assertFalse(counts.has("a\u0000.com"))
        assertTrue(counts.has("b.com"))
        val tree = SettingsSchema.sanitize("stats", JSONObject().put("n", "he\u0000llo\u202E")) as JSONObject
        assertEquals("hello", tree.getString("n"))
    }

    @Test
    fun customSitesAreCappedAtTheEngineLimit() {
        val sites = JSONArray().also { a -> repeat(5_000) { a.put(JSONObject().put("host", "s$it.example")) } }
        assertEquals(500, (SettingsSchema.sanitize("customSites", sites) as JSONArray).length())
    }

    private fun sites(n: Int) = JSONArray().also { a ->
        for (i in 0 until n) a.put(JSONObject().put("domain", "s$i.example").put("enabled", true))
    }

    private fun park(raw: JSONArray, fileLegacy: String? = null) =
        SettingsJson.parkCustomSites(raw, SettingsSchema.sanitize("customSites", raw) as JSONArray, fileLegacy)

    @Test
    fun sitesPastTheCapAreAddedToLegacyOnce() {
        assertNull(park(sites(500)))
        val old = """{"recipeStats":1,"customSites":["old.co.uk"]}"""
        val parked = park(sites(502), old)!!
        assertEquals(3, parked.count)
        assertTrue(parked.overLimit)
        val legacy = JSONObject(parked.legacy!!)
        assertEquals(1, legacy.getInt("recipeStats"))
        assertEquals("s501.example", legacy.getJSONArray("customSites").getJSONObject(2).getString("domain"))
        // The same file again, onto what the first import stored.
        assertEquals(parked.legacy, SettingsJson.mergeLegacy(Result.success(parked.legacy), park(sites(502), old)!!.legacy!!))
    }

    @Test
    fun anEntryThatCannotBeStoredIsReportedNotDropped() {
        val raw = sites(500).put("x".repeat(SettingsSchema.MAX_STRING + 1))
        assertNull(park(raw)!!.legacy)
    }
}
