package com.usha.fitshield

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import java.io.ByteArrayInputStream
import java.lang.ref.WeakReference

/**
 * One place that decides what a FitShield WebView may load.
 *
 * Both activities expose a native `@JavascriptInterface` bridge to their WebView.
 * Every frame of a WebView can reach such an interface, so the bridge is only as
 * trustworthy as the set of pages that can ever be loaded into that WebView. The
 * set is therefore pinned to the bundled assets origin
 * (`https://appassets.androidplatform.net/assets/`, served by WebViewAssetLoader):
 *
 *  - top-level navigation anywhere else is refused;
 *  - an https link the user taps is handed to the system browser instead, using the
 *    same https-with-a-host rule as [openHttps] (the bridge's `openUrl`);
 *  - http(s) sub-resources from any other origin are answered with an empty 403;
 *  - file and content access, and multiple windows, are switched off.
 */
internal object WebViewSecurity {
    const val ASSET_HOST = "appassets.androidplatform.net"
    const val ASSET_PATH_PREFIX = "/assets/"
    const val START_URL = "https://$ASSET_HOST${ASSET_PATH_PREFIX}web/index.html"
    const val BLOCK_URL = "https://$ASSET_HOST${ASSET_PATH_PREFIX}web/block.html"

    /** True only for a page bundled in the APK and served by the asset loader. */
    fun isAppOrigin(uri: Uri?): Boolean =
        uri != null && uri.scheme == "https" && uri.host == ASSET_HOST &&
            (uri.path ?: "").startsWith(ASSET_PATH_PREFIX)

    /** True for an https URL with a host: the only kind ever handed to another app. */
    fun isOpenableExternally(uri: Uri?): Boolean =
        uri != null && uri.scheme == "https" && !uri.host.isNullOrEmpty()

    /** True when the link was handed to another app; false if refused or nothing could open it. */
    fun openHttps(activity: Activity, uri: Uri): Boolean {
        if (!isOpenableExternally(uri)) return false
        return runCatching {
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.isSuccess
    }

    /** Apply the restrictive WebView settings shared by both screens. */
    fun harden(webView: WebView) {
        val s = webView.settings
        s.javaScriptEnabled = true          // the UI is a web app
        s.domStorageEnabled = true
        s.allowFileAccess = false           // nothing is loaded from file://
        s.allowContentAccess = false        // nor from content://
        s.setSupportMultipleWindows(false)  // window.open cannot create a second, unvetted WebView
        s.javaScriptCanOpenWindowsAutomatically = false
        s.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }

    /** Fully release a WebView: no bridge, no parent, no renderer. Safe to call twice. */
    fun destroy(webView: WebView?, vararg bridgeNames: String) {
        if (webView == null) return
        runCatching { bridgeNames.forEach { webView.removeJavascriptInterface(it) } }
        runCatching { webView.stopLoading() }
        runCatching { (webView.parent as? android.view.ViewGroup)?.removeView(webView) }
        runCatching { webView.destroy() }
    }

    /**
     * The WebViewClient for both screens: serves bundled assets, refuses every
     * other navigation and sub-resource, and forwards a user-tapped https link to
     * the system browser.
     */
    fun client(
        activity: Activity, loader: WebViewAssetLoader, onPageStarted: (() -> Unit)? = null
    ): WebViewClientCompat {
        val ref = WeakReference(activity)   // a WebView client must not pin a destroyed Activity
        return object : WebViewClientCompat() {
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                onPageStarted?.invoke()
                super.onPageStarted(view, url, favicon)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (isAppOrigin(uri)) return false
                // A user tap on a real link may leave the app; a script or redirect may not.
                if (request.hasGesture() && !request.isRedirect) ref.get()?.let { openHttps(it, uri) }
                return true   // never navigate this WebView away from the bundled origin
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val uri = request.url
                if (isAppOrigin(uri)) return loader.shouldInterceptRequest(uri)
                val scheme = uri.scheme
                if (scheme == "http" || scheme == "https") {
                    return WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(),
                        ByteArrayInputStream(ByteArray(0)))
                }
                return null
            }
        }
    }
}
