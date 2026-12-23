package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/** Interruption counters stay exact under concurrency and a reset wins (StatsStore). */
@RunWith(AndroidJUnit4::class)
class StatsStoreTest {
    private lateinit var prefs: SharedPreferences

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        prefs = ctx.getSharedPreferences("stats_store_test", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()
    }

    @Test
    fun concurrentIncrementsAreNotLost() {
        val threads = 8
        val each = 50
        val pool = Executors.newFixedThreadPool(threads)
        val done = CountDownLatch(threads)
        repeat(threads) {
            pool.execute {
                repeat(each) { StatsStore.recordInterruption(prefs, "app") }
                done.countDown()
            }
        }
        done.await()
        pool.shutdown()
        assertEquals((threads * each).toString(), prefs.getString("blockedVisits", null))
        assertEquals(threads * each, JSONObject(prefs.getString("blockedByApp", "{}")!!).getInt("app"))
    }

    @Test
    fun resetDropsInFlightIncrement() {
        val observed = StatsStore.generation
        StatsStore.withWrite(true) { prefs.edit().clear().commit() }
        assertFalse(StatsStore.recordInterruption(prefs, "app", observed))
        assertEquals(null, prefs.getString("blockedVisits", null))
        assertTrue(StatsStore.recordInterruption(prefs, "app"))
        assertEquals("1", prefs.getString("blockedVisits", null))
    }
}
