package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/** StatsStore.increment: the atomic, schema-validated counter path behind statsIncrement. */
@RunWith(AndroidJUnit4::class)
class StatsIncrementTest {
    private lateinit var prefs: SharedPreferences

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        prefs = ctx.getSharedPreferences("stats_increment_test", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()
    }

    @Test
    fun scalarAndMapIncrementsAccumulate() {
        assertEquals(1L, StatsStore.increment(prefs, "blockedVisits", null, 1).count)
        assertEquals(6L, StatsStore.increment(prefs, "blockedVisits", null, 5).count)
        assertEquals("6", prefs.getString("blockedVisits", null))
        assertEquals(2L, StatsStore.increment(prefs, "blockedByDomain", "a.example", 2).count)
        assertEquals(3L, StatsStore.increment(prefs, "blockedByDomain", "a.example", 1).count)
        assertEquals(3, JSONObject(prefs.getString("blockedByDomain", "{}")!!).getInt("a.example"))
    }

    @Test
    fun concurrentIncrementsAreNotLostAndMixWithNativeTicks() {
        val threads = 8
        val each = 40
        val pool = Executors.newFixedThreadPool(threads)
        val done = CountDownLatch(threads)
        repeat(threads) { t ->
            pool.execute {
                repeat(each) {
                    if (t % 2 == 0) StatsStore.increment(prefs, "blockedByApp", "app", 1)
                    else StatsStore.recordInterruption(prefs, "app")
                }
                done.countDown()
            }
        }
        done.await()
        pool.shutdown()
        assertEquals(threads * each, JSONObject(prefs.getString("blockedByApp", "{}")!!).getInt("app"))
    }

    @Test
    fun invalidInputIsRejectedWithoutWriting() {
        assertEquals("invalid_amount", StatsStore.increment(prefs, "blockedVisits", null, 0).reason)
        assertEquals("invalid_amount", StatsStore.increment(prefs, "blockedVisits", null, StatsStore.MAX_STEP + 1).reason)
        assertEquals("invalid_amount", StatsStore.increment(prefs, "blockedVisits", null, -3).reason)
        assertEquals("invalid_key", StatsStore.increment(prefs, "timerSeconds", null, 1).reason)
        assertEquals("invalid_key", StatsStore.increment(prefs, WebAppBridge.ACCESSIBILITY_CONSENT_KEY, null, 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedByApp", null, 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedByApp", "", 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedByApp", "__proto__", 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedByApp", "x".repeat(201), 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedByApp", "a\nb", 1).reason)
        assertEquals("invalid_field", StatsStore.increment(prefs, "blockedVisits", "field", 1).reason)
        assertTrue(prefs.all.isEmpty())
    }

    @Test
    fun scalarClampsAtSchemaMaximumAndMapRefusesNewLabelWhenFull() {
        prefs.edit().putString("blockedVisits", "999999999").commit()
        assertEquals(1_000_000_000L, StatsStore.increment(prefs, "blockedVisits", null, 5).count)
        val full = JSONObject()
        repeat(5_000) { full.put("k$it", 1) }
        prefs.edit().putString("blockedByCategory", full.toString()).commit()
        assertEquals("limit_reached", StatsStore.increment(prefs, "blockedByCategory", "new", 1).reason)
        assertEquals(2L, StatsStore.increment(prefs, "blockedByCategory", "k0", 1).count)
    }

    @Test
    fun malformedStoredValueIsTreatedAsZeroNotCrash() {
        prefs.edit().putString("blockedByApp", "not json").putString("blockedVisits", "oops").commit()
        assertEquals(1L, StatsStore.increment(prefs, "blockedByApp", "a", 1).count)
        assertEquals(1L, StatsStore.increment(prefs, "blockedVisits", null, 1).count)
    }

    @Test
    fun incrementAfterResetStartsFromZero() {
        StatsStore.increment(prefs, "blockedVisits", null, 4)
        StatsStore.withWrite(true) { prefs.edit().remove("blockedVisits").commit() }
        assertNull(prefs.getString("blockedVisits", null))
        assertEquals(1L, StatsStore.increment(prefs, "blockedVisits", null, 1).count)
    }
}
