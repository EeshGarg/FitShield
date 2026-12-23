package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** SharedPreferences schema migration (PrefsMigration). Uses private scratch files, never the real ones. */
@RunWith(AndroidJUnit4::class)
class PrefsMigrationTest {
    private lateinit var prefs: SharedPreferences
    private lateinit var meta: SharedPreferences

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        prefs = ctx.getSharedPreferences("migration_test_prefs", Context.MODE_PRIVATE)
        meta = ctx.getSharedPreferences("migration_test_meta", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()
        meta.edit().clear().commit()
    }

    private fun version() = meta.getInt(PrefsMigration.VERSION_KEY, -1)

    @Test
    fun freshInstallJustStampsTheVersion() {
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals(PrefsMigration.CURRENT, version())
        assertTrue(prefs.all.isEmpty())
    }

    @Test
    fun legacy10ValuesAreConvertedAndCanonicalOnesKept() {
        prefs.edit()
            .putString("themeMode", "dark")               // bare word (never JSON)
            .putString("timerSeconds", "\"30\"")          // double-encoded number
            .putString("enabled", "\"true\"")             // double-encoded boolean
            .putString("askIntent", "true")               // already canonical
            .putString("uiLanguage", "\"en\"")
            .putString("pantry", "[\"rice\",\"eggs\"]")
            .putString(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, "\"2026-01-01T00:00:00Z\"")
            .putString("keepAliveEnabled", "true")
            .commit()
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals("\"dark\"", prefs.getString("themeMode", null))
        assertEquals("30", prefs.getString("timerSeconds", null))
        assertEquals("true", prefs.getString("enabled", null))
        assertEquals("true", prefs.getString("askIntent", null))
        assertEquals("\"en\"", prefs.getString("uiLanguage", null))
        assertEquals("[\"rice\",\"eggs\"]", prefs.getString("pantry", null))
        assertEquals("\"2026-01-01T00:00:00Z\"", prefs.getString(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, null))
        assertEquals("true", prefs.getString("keepAliveEnabled", null))
        assertEquals(PrefsMigration.CURRENT, version())
    }

    @Test
    fun malformedValuesAreNeverDeletedOrReset() {
        prefs.edit()
            .putString("timerSeconds", "not a number")
            .putString("frictionProfile", "\"bogus\"")
            .putString("passDurationMinutes", "99999")    // would clamp: meaning would change
            .putString("customSites", "{broken")
            .putString("unknownKey", "whatever")
            .putInt("enabled", 7)                          // wrong storage type entirely
            .commit()
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals("not a number", prefs.getString("timerSeconds", null))
        assertEquals("\"bogus\"", prefs.getString("frictionProfile", null))
        assertEquals("99999", prefs.getString("passDurationMinutes", null))
        assertEquals("{broken", prefs.getString("customSites", null))
        assertEquals("whatever", prefs.getString("unknownKey", null))
        assertEquals(7, prefs.getInt("enabled", -1))
        assertEquals(PrefsMigration.CURRENT, version())
    }

    @Test
    fun migrationIsIdempotent() {
        prefs.edit().putString("themeMode", "dark").putString("timerSeconds", "\"45\"").commit()
        assertTrue(PrefsMigration.run(prefs, meta))
        val once = HashMap(prefs.all)
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals(once, HashMap(prefs.all))
        // Even with the version rewound, a second pass changes nothing.
        meta.edit().remove(PrefsMigration.VERSION_KEY).commit()
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals(once, HashMap(prefs.all))
    }

    @Test
    fun newerVersionLeavesDataUntouched() {
        meta.edit().putInt(PrefsMigration.VERSION_KEY, PrefsMigration.CURRENT + 5).commit()
        prefs.edit().putString("themeMode", "dark").commit()
        assertTrue(PrefsMigration.run(prefs, meta))
        assertEquals("dark", prefs.getString("themeMode", null))
        assertEquals(PrefsMigration.CURRENT + 5, version())
    }

    @Test
    fun convertNeverChangesMeaning() {
        assertEquals("\"dark\"", PrefsMigration.convert("themeMode", "dark"))
        assertEquals("30.0", PrefsMigration.convert("timerSeconds", "30.0"))
        assertNull(PrefsMigration.convert("timerSeconds", "5000"))
        assertNull(PrefsMigration.convert("enabled", "maybe"))
    }
}
