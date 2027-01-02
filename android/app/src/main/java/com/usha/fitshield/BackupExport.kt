package com.usha.fitshield

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONObject

/**
 * Builds and writes the settings backup. Backup contents are never logged.
 *
 * The file holds the same typed JSON the share path always produced: each stored
 * value is JSON text (android-shim.js stores JSON.stringify output), so the parsed
 * value ("dark", 90, {...}) is emitted the way the extension does. Device-local /
 * native-internal state and the accessibility consent are never exported (consent
 * is given per device).
 */
internal object BackupExport {

    const val FILE_NAME = "fitshield-settings.json"
    const val ENCRYPTED_FILE_NAME = "fitshield-settings-encrypted.json"
    const val MIME = "application/json"

    fun build(context: Context): String {
        val prefs = context.getSharedPreferences("fitshield", Context.MODE_PRIVATE)
        return render(prefs.all, versionName(context), java.time.Instant.now().toString())
    }

    fun versionName(context: Context): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
            .getOrNull() ?: ""

    /**
     * The backup text for a preference map. The only serializer of the plaintext export:
     * [SettingsJson.restoreTooLarge] measures a would-be restore with it.
     */
    fun render(all: Map<String, *>, version: String, exportedAt: String): String {
        val settings = JSONObject()
        all.forEach { (k, v) ->
            if (k == WebAppBridge.ACCESSIBILITY_CONSENT_KEY || k in SettingsJson.DEVICE_LOCAL_KEYS) return@forEach
            val s = v as? String ?: return@forEach
            // One unparsable or non-finite value (e.g. 1e999) skips only itself.
            runCatching { settings.put(k, SettingsJson.parseStored(s)) }
        }
        return JSONObject()
            .put("_type", "fitshield-settings-backup")
            .put("schema", 1)
            .put("valueFormat", "typed")
            .put("version", version)
            .put("exportedAt", exportedAt)
            .put("keyCount", settings.length())
            .put("settings", settings)
            .toString(2)
    }

    /**
     * Write [text] to [uri] and read it back to confirm every byte landed. Returns
     * true only when the file verifiably holds the full backup. A failure after the
     * stream opened (the document is truncated by then) deletes the partial file on a
     * best-effort basis, so no half-written backup is left looking like a real one. If
     * the stream never opened, the document is not touched: the user may have picked an
     * older good backup to overwrite.
     */
    fun writeVerified(resolver: ContentResolver, uri: Uri, text: String): Boolean {
        val bytes = text.toByteArray(Charsets.UTF_8)
        var opened = false
        val ok = runCatching {
            // "wt" truncates, so a pre-existing longer file cannot leave a stale tail.
            val out = resolver.openOutputStream(uri, "wt") ?: return@runCatching false
            opened = true
            out.use {
                it.write(bytes)
                it.flush()
            }
            // Read back and compare every byte, not just the length.
            val back = resolver.openInputStream(uri)?.use { it.readBytes() }
            back != null && back.contentEquals(bytes)
        }.getOrDefault(false)
        if (!ok && opened) runCatching { DocumentsContract.deleteDocument(resolver, uri) }
        return ok
    }
}
