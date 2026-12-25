package com.usha.fitshield

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat

/**
 * Posts the "rest is over" notification when the rest alarm fires while the app is
 * not in the foreground (while it is, the page shows the rest end itself).
 *
 * The alarm is `setAndAllowWhileIdle`: INEXACT, so Android may deliver it minutes
 * late under Doze or battery saver. Exact alarms need SCHEDULE_EXACT_ALARM, which
 * FitShield deliberately does not request. Nothing here reads or sends user data.
 */
class RestAlarmReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (MainActivity.inForeground) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) return
        val title = WorkoutRules.sanitizeNotificationText(intent.getStringExtra(EXTRA_TITLE), DEFAULT_TITLE)
        val text = WorkoutRules.sanitizeNotificationText(intent.getStringExtra(EXTRA_TEXT), DEFAULT_TEXT)
        runCatching {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT)
                        .apply { setShowBadge(false) }
                )
            }
            val open = PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val n = android.app.Notification.Builder(context, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            nm.notify(NOTIF_ID, n)
        }
    }

    companion object {
        const val ACTION = "com.usha.fitshield.REST_OVER"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"
        private const val CHANNEL_ID = "fitshield_rest"
        private const val CHANNEL_NAME = "Rest timer"
        private const val DEFAULT_TITLE = "Rest is over"
        private const val DEFAULT_TEXT = "Time for your next set."
        // Notification ids: 2 = keep-alive service, 3 = this rest alert.
        private const val NOTIF_ID = 3
        private const val REQUEST_CODE = 3

        private fun pending(context: Context, title: String?, text: String?, flags: Int): PendingIntent? =
            PendingIntent.getBroadcast(
                context, REQUEST_CODE,
                Intent(context, RestAlarmReceiver::class.java).setAction(ACTION)
                    .putExtra(EXTRA_TITLE, title).putExtra(EXTRA_TEXT, text),
                flags or PendingIntent.FLAG_IMMUTABLE
            )

        fun schedule(context: Context, endsAtEpochMs: Long, title: String?, text: String?) {
            val am = context.getSystemService(AlarmManager::class.java) ?: return
            val pi = pending(context, title, text, PendingIntent.FLAG_UPDATE_CURRENT) ?: return
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, endsAtEpochMs, pi)
        }

        fun cancel(context: Context) {
            val am = context.getSystemService(AlarmManager::class.java) ?: return
            pending(context, null, null, PendingIntent.FLAG_NO_CREATE)?.let { am.cancel(it); it.cancel() }
            runCatching { context.getSystemService(NotificationManager::class.java).cancel(NOTIF_ID) }
        }
    }
}
