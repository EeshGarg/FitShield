package com.usha.fitshield

import android.content.Context
import android.content.SharedPreferences
import android.content.res.Configuration
import android.graphics.drawable.ColorDrawable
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
 * The window is painted the in-app theme's background ([ThemeBars]) behind the
 * bars, and the bar icons contrast with it. System mode follows the phone.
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
        // A theme change, import or reset repaints the bars. SharedPreferences holds its
        // listeners weakly, so the WebView keeps this one alive.
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == null || key == "themeMode" || key == "themeColors") updateBarContrast(activity)
        }
        prefs(activity).registerOnSharedPreferenceChangeListener(listener)
        webView.tag = listener
        ViewCompat.requestApplyInsets(container)
        return container
    }

    /** Paint the bars the app theme's background and pick icons that show on it. */
    @Suppress("DEPRECATION") // statusBarColor is ignored from Android 15, needed before it.
    fun updateBarContrast(activity: AppCompatActivity) {
        val night = (activity.resources.configuration.uiMode and
            Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val prefs = prefs(activity)
        val bg = ThemeBars.background(
            runCatching { prefs.getString("themeMode", null) }.getOrNull(),
            runCatching { prefs.getString("themeColors", null) }.getOrNull(),
            night
        )
        val window = activity.window
        window.setBackgroundDrawable(ColorDrawable(bg))
        window.statusBarColor = bg
        window.navigationBarColor = bg
        val light = ThemeBars.needsDarkIcons(bg)
        val c = WindowCompat.getInsetsController(window, window.decorView)
        c.isAppearanceLightStatusBars = light
        c.isAppearanceLightNavigationBars = light
    }

    private fun prefs(activity: AppCompatActivity) =
        activity.getSharedPreferences("fitshield", Context.MODE_PRIVATE)
}
