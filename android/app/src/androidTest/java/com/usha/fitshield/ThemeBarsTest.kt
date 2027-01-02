package com.usha.fitshield

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ThemeBarsTest {
    private val paper = 0xFFF2F2EE.toInt()
    private val night = 0xFF0D1117.toInt()

    private fun bg(mode: String?, colors: String?, phoneNight: Boolean) =
        ThemeBars.background(mode, colors, phoneNight)

    @Test fun anAppChoiceOverridesThePhone() {
        assertEquals(paper, bg("\"light\"", null, true))
        assertEquals(night, bg("\"dark\"", null, false))
        assertTrue(ThemeBars.needsDarkIcons(paper))
        assertFalse(ThemeBars.needsDarkIcons(night))
    }

    @Test fun systemFollowsThePhoneEvenOverAnUntouchedPreset() {
        val dark = """{"bg":"#0d1117","panel":"#161c25","text":"#f3f8fb","accent":"#7ef0a8","radius":16}"""
        assertEquals(night, bg(null, null, true))
        assertEquals(paper, bg("\"system\"", dark, false))
        assertEquals(night, bg("\"system\"", """{"radius":4}""", true))
    }

    @Test fun pickedColoursWin() {
        assertEquals(0xFF102030.toInt(), bg("\"light\"", """{"bg":"#102030"}""", false))
        assertEquals(0xFFAABBCC.toInt(), bg("\"system\"", """{"bg":"#abc"}""", true))
    }

    @Test fun retiredLightPresetDrawsAsTodaysLight() =
        assertEquals(paper, bg("\"light\"", """{"bg":"#F5F7FA","panel":"#ffffff"}""", true))

    @Test fun malformedStorageFallsBack() {
        assertEquals(night, bg("garbage", "not json", true))
        assertEquals(paper, bg("\"dark\"", """{"bg":"url(x)"}""", false))
        assertEquals(night, bg("\"dark\"", "[]", false))
    }
}
