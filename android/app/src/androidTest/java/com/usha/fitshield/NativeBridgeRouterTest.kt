package com.usha.fitshield

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The message bridge's gatekeeping. [NativeBridgeRouter.handle] is a pure function
 * of (origin, frame, text), so these run without a WebView.
 */
@RunWith(AndroidJUnit4::class)
class NativeBridgeRouterTest {

    private var calls = 0
    private val router = NativeBridgeRouter(mapOf(
        "echo" to { a -> calls++; a.opt(0) },
        "action" to { _ -> calls++; NativeBridgeRouter.obj("""{"action":"x","ok":false,"reason":"protected_key"}""") },
        "boom" to { _ -> throw IllegalStateException("nope") },
        "unit" to { _ -> Unit }
    ))

    private fun req(method: String, vararg args: Any, id: Int = 7) =
        JSONObject().put("id", id).put("method", method).put("args", JSONArray(args.toList())).toString()

    private val origin = NativeBridgeRouter.ALLOWED_ORIGIN

    @Test
    fun theAllowedOriginIsExactlyTheAssetHost() {
        assertEquals("https://appassets.androidplatform.net", origin)
    }

    @Test
    fun aMessageFromAnotherOriginIsDroppedWithoutRunningAnything() {
        for (bad in listOf(
            "https://evil.example", "http://appassets.androidplatform.net", "null", "",
            "https://appassets.androidplatform.net.evil.example", "https://appassets.androidplatform.net:8443",
            "data:", "file://", null
        )) {
            assertNull("origin $bad must get no reply", router.handle(bad, true, req("echo", "x")))
        }
        assertEquals(0, calls)
    }

    @Test
    fun aMessageFromASubFrameIsDropped() {
        assertNull(router.handle(origin, false, req("echo", "x")))
        assertEquals(0, calls)
    }

    @Test
    fun malformedOrOversizeRequestsAreDroppedSilently() {
        assertNull(router.handle(origin, true, null))
        assertNull(router.handle(origin, true, "not json"))
        assertNull(router.handle(origin, true, """{"method":"echo","args":["x"]}"""))          // no id
        assertNull(router.handle(origin, true, """{"id":"7","method":"echo","args":["x"]}""")) // id not an int
        assertNull(router.handle(origin, true, "x".repeat(NativeBridgeRouter.MAX_MESSAGE_CHARS + 1)))
        assertEquals(0, calls)
    }

    @Test
    fun anUnknownMethodIsRefusedAndNeverReachesNative() {
        val reply = JSONObject(router.handle(origin, true, req("storageClear"))!!)
        assertFalse(reply.getBoolean("ok"))
        assertEquals("unknown_method", reply.getString("reason"))
        assertEquals(7, reply.getInt("id"))
    }

    @Test
    fun aMissingMethodNameIsABadRequest() {
        val reply = JSONObject(router.handle(origin, true, """{"id":3,"args":[]}""")!!)
        assertEquals("bad_request", reply.getString("reason"))
    }

    @Test
    fun anAllowedMessageRoundTripsItsResult() {
        val reply = JSONObject(router.handle(origin, true, req("echo", "hello"))!!)
        assertTrue(reply.getBoolean("ok"))
        assertEquals("hello", reply.getString("result"))
        assertEquals(1, calls)
    }

    @Test
    fun theActionContractSurvivesInsideResult() {
        val result = JSONObject(router.handle(origin, true, req("action"))!!).getJSONObject("result")
        assertEquals("x", result.getString("action"))
        assertFalse(result.getBoolean("ok"))
        assertEquals("protected_key", result.getString("reason"))
    }

    @Test
    fun aThrowingHandlerIsABridgeErrorNotACrash() {
        val reply = JSONObject(router.handle(origin, true, req("boom"))!!)
        assertFalse(reply.getBoolean("ok"))
        assertEquals("bridge_error", reply.getString("reason"))
    }

    @Test
    fun aVoidHandlerAnswersNull() {
        val reply = JSONObject(router.handle(origin, true, req("unit"))!!)
        assertTrue(reply.getBoolean("ok"))
        assertTrue(reply.isNull("result"))
    }
}
