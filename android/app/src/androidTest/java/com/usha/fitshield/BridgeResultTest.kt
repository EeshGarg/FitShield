package com.usha.fitshield

import android.content.Context
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Bridge failures must be observable (result JSON), never silent. Device/emulator only. */
@RunWith(AndroidJUnit4::class)
class BridgeResultTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val prefs get() = context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)

    @Test
    fun protectedKeyWriteReportsFailureAndIsRecorded() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val bridge = WebAppBridge(activity)
                val r = JSONObject(bridge.storageSet(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, "\"x\""))
                assertFalse(r.getBoolean("ok"))
                assertEquals("protected_key", r.getString("reason"))
                assertEquals(r.toString(), JSONObject(bridge.lastResult()).toString())
            }
        }
    }

    @Test
    fun settingsDeepLinkWithoutConsentReportsConsentRequired() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                prefs.edit().remove(WebAppBridge.ACCESSIBILITY_CONSENT_KEY).commit()
                val r = JSONObject(WebAppBridge(activity).openAccessibilitySettings())
                assertFalse(r.getBoolean("ok"))
                assertEquals("consent_required", r.getString("reason"))
            }
        }
    }

    @Test
    fun nonHttpsLinkIsRefusedVisibly() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val r = JSONObject(WebAppBridge(activity).openUrl("javascript:alert(1)"))
                assertFalse(r.getBoolean("ok"))
                assertEquals("blocked_url", r.getString("reason"))
            }
        }
    }

    @Test
    fun checkedWriteSucceedsAndPersists() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val r = JSONObject(WebAppBridge(activity).storageSetChecked("themeMode", "\"dark\""))
                assertTrue(r.getBoolean("ok"))
                assertEquals("\"dark\"", prefs.getString("themeMode", null))
            }
        }
    }

    @Test
    fun backupBuildIsTypedAndExcludesConsent() {
        prefs.edit().putString("themeMode", "\"dark\"")
            .putString(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, "\"2026\"").commit()
        val backup = JSONObject(BackupExport.build(context))
        assertEquals("fitshield-settings-backup", backup.getString("_type"))
        assertEquals("dark", backup.getJSONObject("settings").getString("themeMode"))
        assertFalse(backup.getJSONObject("settings").has(WebAppBridge.ACCESSIBILITY_CONSENT_KEY))
    }
}
