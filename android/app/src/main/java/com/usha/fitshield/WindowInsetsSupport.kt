package com.usha.fitshield

import android.content.res.Configuration
import android.view.View
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Edge-to-edge window handling shared by MainActivity and BlockActivity.
 *
 * With targetSdk 35+ the platform forces edge-to-edge, so the WebView would
 * otherwise sit under the status bar, the gesture/3-button navigation bar and
 * the display cutout, and the keyboard would cover focused inputs.
 *
 * Design: the content root (the WebView's parent) gets PADDING that tracks
 * systemBars | displayCutout | ime. The WebView is therefore laid out only in
 * the clear area, so no web change is needed, env(safe-area-inset-*) is 0 in
 * the page (no double inset), and resizing the WebView for the keyboard makes
 * Chromium scroll the focused field into view (adjustResize semantics).
 * The window background (theme, day/night aware) shows behind the bars, and
 * bar icon contrast follows the current night mode.
 */
object WindowInsetsSupport {

    /** Installs [webView] as content and pads the content root by the insets. */
    fun install(activity: AppCompatActivity, webView: WebView): View {
        WindowCompat.setDecorFitsSystemWindows(activity.window, false)
        activity.setContentView(webView)
        val container = activity.findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            val p = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            v.setPadding(p.left, p.top, p.right, p.bottom)
            WindowInsetsCompat.CONSUMED
        }
        updateBarContrast(activity)
        ViewCompat.requestApplyInsets(container)
        return container
    }

    /** Dark icons on light theme, light icons on dark theme (status + nav bar). */
    fun updateBarContrast(activity: AppCompatActivity) {
        val night = (activity.resources.configuration.uiMode and
            Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val c = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
        c.isAppearanceLightStatusBars = !night
        c.isAppearanceLightNavigationBars = !night
    }
}
