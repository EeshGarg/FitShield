package com.usha.fitshield

import android.content.Context
import android.net.Uri
import android.webkit.JavascriptInterface
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented checks for the WebView bridge hardening (run on a device or
 * emulator: `./gradlew connectedAndroidTest`; they do not run on the JVM).
 */
@RunWith(AndroidJUnit4::class)
class BridgeSecurityTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val prefs get() = context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)

    // ---- finding 1: only the bundled origin may host the bridge ----------------

    @Test
    fun onlyTheBundledAssetOriginIsAnAppOrigin() {
        assertTrue(WebViewSecurity.isAppOrigin(Uri.parse("https://appassets.androidplatform.net/assets/web/index.html")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("https://evil.example/assets/web/index.html")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("http://appassets.androidplatform.net/assets/web/index.html")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("https://appassets.androidplatform.net.evil.example/assets/x")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("https://appassets.androidplatform.net/other/x")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("file:///android_asset/web/index.html")))
        assertFalse(WebViewSecurity.isAppOrigin(Uri.parse("javascript:alert(1)")))
        assertFalse(WebViewSecurity.isAppOrigin(null))
    }

    // ---- finding 2: the block screen's bridge is the reduced one ---------------

    @Test
    fun blockPageBridgeExposesNoDashboardMethods() {
        val exposed = BlockPageBridge::class.java.methods
            .filter { it.isAnnotationPresent(JavascriptInterface::class.java) }
            .map { it.name }
            .toSet()
        for (forbidden in listOf(
            "storageClear", "storageRemove", "importSettings", "exportSettings", "setKeepAlive",
            "recordAccessibilityConsent", "clearAccessibilityConsent", "openAccessibilitySettings",
        )) {
            assertFalse("$forbidden must not be reachable from the block screen", forbidden in exposed)
        }
        assertTrue("storageGet" in exposed)
    }

    // ---- finding 12: consent is written only by recordAccessibilityConsent -----

    @Test
    fun pageCannotOverwriteNativeCountersButCanResetThem() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                prefs.edit().putString("blockedVisits", "5").commit()
                val bridge = WebAppBridge(activity)
                for (k in listOf("blockedVisits", "blockedByApp", "stats")) {
                    assertTrue(bridge.storageSet(k, "{}").contains("protected_key"))
                    assertTrue(bridge.storageSetChecked(k, "{}").contains("protected_key"))
                }
                assertEquals("5", bridge.storageGet("blockedVisits"))
                bridge.storageRemove("blockedVisits")
                prefs.edit().commit()
                assertEquals(null, bridge.storageGet("blockedVisits"))
            }
        }
    }

    @Test
    fun consentCannotBeForgedOrErasedThroughGenericStorage() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val key = WebAppBridge.ACCESSIBILITY_CONSENT_KEY
                prefs.edit().remove(key).commit()
                val bridge = WebAppBridge(activity)

                bridge.storageSet(key, "\"forged\"")
                assertFalse(bridge.accessibilityConsentGiven())

                bridge.recordAccessibilityConsent()
                prefs.edit().commit()
                assertTrue(bridge.accessibilityConsentGiven())

                bridge.storageRemove(key)
                assertTrue("storageRemove must not withdraw consent", bridge.accessibilityConsentGiven())

                bridge.storageSet("themeMode", "\"dark\"")
                bridge.storageClear()
                prefs.edit().commit()
                assertTrue("factory reset must keep the consent record", bridge.accessibilityConsentGiven())
                assertEquals(null, bridge.storageGet("themeMode"))

                bridge.clearAccessibilityConsent()
                prefs.edit().commit()
                assertFalse(bridge.accessibilityConsentGiven())
            }
        }
    }

    @Test
    fun pageCannotWriteNativeOwnedKeysOrOversizeInput() {
        assertTrue(WebAppBridge.isPageProtected("appUnlocks", "{}"))
        assertTrue(WebAppBridge.isPageProtected("keepAliveEnabled", "true"))
        assertTrue(WebAppBridge.isPageProtected("", "x"))
        assertTrue(WebAppBridge.isPageProtected("k".repeat(201), "x"))
        assertTrue(WebAppBridge.isPageProtected("themeMode", "x".repeat(2 * 1024 * 1024 + 1)))
        assertFalse(WebAppBridge.isPageProtected("themeMode", "\"dark\""))
    }

    @Test
    fun blockPageBridgeCannotWriteDeviceLocalKeys() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val bridge = BlockPageBridge(activity)
                bridge.storageSet("appUnlocks", "{\"x\":9999999999999}")
                bridge.storageSet(WebAppBridge.ACCESSIBILITY_CONSENT_KEY, "\"forged\"")
                assertEquals(null, bridge.storageGet("appUnlocks"))
                assertEquals(null, bridge.storageGet(WebAppBridge.ACCESSIBILITY_CONSENT_KEY))
                assertTrue(bridge.storageSet("blockedVisits", "99").contains("protected_key"))
                assertTrue(bridge.storageSet("k".repeat(201), "x").contains("protected_key"))
                assertNotNull(bridge.getVersion())
            }
        }
    }

    // ---- finding 4: Back on the block screen goes home, via the dispatcher -----

    @Test
    fun backOnTheBlockScreenFinishesIt() {
        val intent = android.content.Intent(context, BlockActivity::class.java)
            .putExtra(BlockActivity.EXTRA_BRAND_ID, "test")
        ActivityScenario.launch<BlockActivity>(intent).use { scenario ->
            scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
            // goHome() finishes the activity; the scenario reaches DESTROYED.
            scenario.moveToState(androidx.lifecycle.Lifecycle.State.DESTROYED)
        }
    }
}
