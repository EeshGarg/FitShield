package com.usha.fitshield

import android.app.Application

/**
 * Earliest in-process entry point: runs before any activity or service (the
 * accessibility service can start before MainActivity), so settings are migrated
 * before the first read.
 */
class FitShieldApp : Application() {
    override fun onCreate() {
        super.onCreate()
        PrefsMigration.runOnce(this)
    }
}
