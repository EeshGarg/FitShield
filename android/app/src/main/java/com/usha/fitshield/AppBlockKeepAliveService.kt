package com.usha.fitshield

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder

/**
 * Optional "background protection" foreground service — OFF by default, opt-in
 * from the app-blocking panel.
 *
 * It does no work and reads nothing. It exists only to run a quiet, low-importance
 * ongoing notification so that aggressive OEM battery managers keep the app
 * process resident and the [FitShieldAccessibilityService] responsive after long
 * idle periods. App blocking itself is done entirely by the accessibility service
 * (which is already system-bound and self-recovering) — this is belt-and-suspenders
 * for devices that freeze idle apps.
 *
 * START_STICKY so the system re-creates the service (and the process) if it is
 * killed, keeping the process warm.
 */
class AppBlockKeepAliveService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // A null intent is the system re-creating a START_STICKY service after it was
        // killed. If the user has since switched the keep-alive off (or reset the
        // app) there is nothing to resume.
        if (intent == null && !enabledInPrefs(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        // From the background (a sticky restart) Android 12+ can refuse a foreground
        // start, and a missing grant can raise SecurityException. Neither may crash
        // the process: give up quietly. MainActivity.onResume starts it again.
        val started = runCatching { startForeground(NOTIF_ID, buildNotification()) }.isSuccess
        if (!started) {
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    private fun buildNotification(): Notification {
        val channelId = "fitshield_keepalive"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channelId, getString(R.string.keepalive_channel_name),NotificationManager.IMPORTANCE_MIN)
                    .apply { setShowBadge(false) }
            )
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, channelId)
            .setContentTitle(getString(R.string.keepalive_notification_title))
            .setContentText(getString(R.string.keepalive_notification_text))
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    companion object {
        // Notification id: 2 = this keep-alive service (the only notification FitShield posts).
        private const val NOTIF_ID = 2

        /** The user's opt-in (the "keepAliveEnabled" switch); off unless clearly "true". */
        fun enabledInPrefs(context: Context): Boolean =
            context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)
                .getString("keepAliveEnabled", null)?.trim('"') == "true"

        fun start(context: Context) {
            val i = Intent(context, AppBlockKeepAliveService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(i)
            else context.startService(i)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, AppBlockKeepAliveService::class.java))
        }
    }
}
