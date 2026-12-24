package com.usha.fitshield

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** One native method: JSON arguments in, a JSON-representable value out (or a throw). */
internal typealias NativeMethod = (JSONArray) -> Any?

/**
 * Message-based replacement for the `@JavascriptInterface` bridges.
 *
 * A `@JavascriptInterface` object is reachable from EVERY frame of the WebView,
 * whatever its origin (a `data:` or `about:blank` iframe included). A
 * `WebViewCompat.addWebMessageListener` is registered for an explicit origin rule
 * and the system hands each message the origin and frame it really came from, so
 * native code can refuse everything that is not the bundled page.
 *
 * Wire protocol (all strings):
 *  - page -> native: `{"id":<int>,"method":"<name>","args":[...]}`
 *  - native -> page: `{"id":<int>,"ok":true,"result":<value>}` or
 *    `{"id":<int>,"ok":false,"reason":"<code>"}`
 *
 * This class is deliberately free of WebView types so it can be exercised directly:
 * [handle] is a pure function of (origin, frame, text).
 */
internal class NativeBridgeRouter(private val methods: Map<String, NativeMethod>) {

    /**
     * The reply for one inbound message, or null when it must be DROPPED SILENTLY:
     * wrong origin, not the main frame, oversize, or not even a request. A dropped
     * message gets no answer at all, so a foreign frame learns nothing about what
     * exists on this side.
     */
    fun handle(sourceOrigin: String?, isMainFrame: Boolean, raw: String?): String? {
        if (sourceOrigin != ALLOWED_ORIGIN || !isMainFrame) return null
        if (raw == null || raw.length > MAX_MESSAGE_CHARS) return null
        val request = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        if (!request.has("id") || request.opt("id") !is Int) return null
        val id = request.getInt("id")
        val name = request.opt("method") as? String ?: return fail(id, "bad_request")
        val method = methods[name] ?: return fail(id, "unknown_method")
        val args = request.optJSONArray("args") ?: JSONArray()
        return try {
            val value = method(args)
            JSONObject().put("id", id).put("ok", true)
                .put("result", if (value == null || value === Unit) JSONObject.NULL else value)
                .toString()
        } catch (e: Throwable) {
            fail(id, "bridge_error")
        }
    }

    private fun fail(id: Int, reason: String): String =
        JSONObject().put("id", id).put("ok", false).put("reason", reason).toString()

    companion object {
        /** The only origin a message may come from. Exact match, no wildcards. */
        const val ALLOWED_ORIGIN = "https://${WebViewSecurity.ASSET_HOST}"

        /** The page-side object name the listener creates (window.fitshieldNative). */
        const val JS_OBJECT = "fitshieldNative"

        /** A 2 MB value can grow ~6x once JSON-escaped; anything bigger is not ours. */
        const val MAX_MESSAGE_CHARS = 12 * 1024 * 1024

        /** Wrap an action method's `{"action","ok",...}` string as a JSON object result. */
        fun obj(json: String): Any = runCatching { JSONObject(json) }.getOrDefault(JSONObject.NULL)

        fun str(args: JSONArray, i: Int): String =
            args.opt(i) as? String ?: throw IllegalArgumentException("arg $i must be a string")
    }
}

/**
 * Attaches a [NativeBridgeRouter] to a WebView through `addWebMessageListener`,
 * restricted to the bundled origin, and publishes the synchronous bootstrap values
 * (`window.__fitshieldBoot`) before any page script runs.
 *
 * Handlers run on one background thread, as `@JavascriptInterface` methods did, so
 * a `commit()` never blocks the UI thread; replies are posted from the main thread.
 */
internal class NativeBridge private constructor(private val executor: ExecutorService) {

    fun close() { executor.shutdownNow() }

    companion object {
        /** Both features are required: the listener and the document-start bootstrap. */
        fun isSupported(): Boolean =
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

        /** Install, or return null (nothing attached) when the WebView lacks the features. */
        fun install(webView: WebView, router: NativeBridgeRouter, boot: JSONObject): NativeBridge? {
            if (!isSupported()) return null
            val rules = setOf(NativeBridgeRouter.ALLOWED_ORIGIN)
            val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "fitshield-bridge").apply { isDaemon = true } }
            val main = Handler(Looper.getMainLooper())
            return try {
                WebViewCompat.addDocumentStartJavaScript(webView, "window.__fitshieldBoot=$boot;", rules)
                WebViewCompat.addWebMessageListener(webView, NativeBridgeRouter.JS_OBJECT, rules) { _, message: WebMessageCompat, sourceOrigin, isMainFrame, replyProxy ->
                    val text = runCatching { message.data }.getOrNull()
                    val origin = sourceOrigin.toString()
                    // Cheap rejections happen here, on the caller's thread, before any queueing.
                    if (origin == NativeBridgeRouter.ALLOWED_ORIGIN && isMainFrame && text != null) {
                        runCatching {
                            executor.execute {
                                val reply = router.handle(origin, isMainFrame, text)
                                if (reply != null) main.post { runCatching { replyProxy.postMessage(reply) } }
                            }
                        }
                    }
                }
                NativeBridge(executor)
            } catch (e: Throwable) {
                executor.shutdownNow()
                null
            }
        }
    }
}
