package com.usha.fitshield

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ForegroundEventFilterTest {
    private val self = "com.usha.fitshield"
    private fun d(pkg: String?, blocked: Boolean, ime: String? = "com.kb", last: String? = null, lastAt: Long = 0, now: Long = 10_000) =
        ForegroundEventFilter.decide(pkg, self, ime, blocked, last, lastAt, now, 1500)

    @Test fun ignoresOwnSystemUiBlankAndIme() {
        assertEquals(ForegroundEventFilter.Action.IGNORE, d(self, false))
        assertEquals(ForegroundEventFilter.Action.IGNORE, d("com.android.systemui", false))
        assertEquals(ForegroundEventFilter.Action.IGNORE, d(null, false))
        assertEquals(ForegroundEventFilter.Action.IGNORE, d("", false))
        assertEquals(ForegroundEventFilter.Action.IGNORE, d("com.kb", false))
    }

    @Test fun otherAppResetsDebounce() =
        assertEquals(ForegroundEventFilter.Action.RESET, d("com.launcher", false))

    @Test fun blockedAppIntervenesThenDebounces() {
        assertEquals(ForegroundEventFilter.Action.INTERVENE, d("com.food", true))
        assertEquals(ForegroundEventFilter.Action.DEBOUNCED, d("com.food", true, last = "com.food", lastAt = 9_000))
        assertEquals(ForegroundEventFilter.Action.INTERVENE, d("com.food", true, last = "com.food", lastAt = 8_000))
        assertEquals(ForegroundEventFilter.Action.INTERVENE, d("com.food", true, last = "com.other", lastAt = 9_900))
    }

    @Test fun imePackageParses() {
        assertEquals("com.kb", ForegroundEventFilter.imePackage("com.kb/.Service"))
        assertNull(ForegroundEventFilter.imePackage(null))
        assertNull(ForegroundEventFilter.imePackage(""))
    }
}
