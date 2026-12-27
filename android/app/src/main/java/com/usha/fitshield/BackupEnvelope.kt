package com.usha.fitshield

import java.util.Base64
import org.json.JSONObject

/**
 * Reads the encrypted backup envelope text (org.json) and hands the fields to [BackupCrypto].
 * Mirrors extension/backup.js decryptEnvelope. Never logs; nothing here touches disk.
 */
internal object BackupEnvelope {

    /** True when [text] (after one leading BOM) is a JSON object whose `format` is the encrypted-backup marker. */
    fun isEncrypted(text: String): Boolean = runCatching {
        (JSONObject(BackupCrypto.stripBom(text)).opt("format") as? String) == BackupCrypto.FORMAT
    }.getOrDefault(false)

    /** Decrypt envelope [text]; throws [BackupCrypto.CryptoException] with one of the stable codes. */
    fun decrypt(text: String, passphrase: String): String {
        val damaged = BackupCrypto.CryptoException("invalidEnvelope")
        val env = runCatching { JSONObject(BackupCrypto.stripBom(text)) }.getOrNull()
        if (env == null || (env.opt("format") as? String) != BackupCrypto.FORMAT) throw damaged
        val kdf = env.optJSONObject("kdf")
        val cipher = env.optJSONObject("cipher")
        val header = BackupCrypto.headerError(
            (env.opt("v") as? Number)?.toDouble(),
            kdf?.opt("name") as? String,
            cipher?.opt("name") as? String
        )
        if (header != null || kdf == null || cipher == null) throw BackupCrypto.CryptoException("unsupportedVersion")
        val iterations = (kdf.opt("iterations") as? Number)?.toDouble()
        if (iterations == null || iterations != Math.floor(iterations) || iterations > Int.MAX_VALUE || iterations < 0) throw damaged
        fun b64(v: Any?): ByteArray = try {
            Base64.getDecoder().decode(v as? String ?: throw damaged)
        } catch (e: IllegalArgumentException) {
            throw damaged
        }
        val envelope = BackupCrypto.Envelope(iterations.toInt(), b64(kdf.opt("salt")), b64(cipher.opt("iv")), b64(env.opt("data")))
        // BackupCrypto.decrypt rejects an out-of-range iteration count BEFORE any key derivation.
        return BackupCrypto.decrypt(envelope, passphrase)
    }
}
