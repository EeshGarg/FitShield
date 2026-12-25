package com.usha.fitshield

import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.text.Normalizer
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Passphrase-encrypted backup envelope, byte-compatible with extension/backup.js
 * (exportEncrypted / decryptEnvelope). No Android imports, so :logic can test it on a JVM.
 *
 * Envelope JSON: {"format":"fitshield-backup-encrypted","v":1,
 *   "kdf":{"name":"PBKDF2-SHA256","iterations":N,"salt":b64},
 *   "cipher":{"name":"AES-GCM-256","iv":b64},"data":b64(ciphertext||16-byte tag)}
 * AES-GCM additional data is the ASCII text "fitshield-backup-encrypted:1".
 * The passphrase is NFC-normalized and UTF-8 encoded before PBKDF2.
 */
object BackupCrypto {
    const val FORMAT = "fitshield-backup-encrypted"
    const val VERSION = 1
    const val ITERATIONS = 600_000
    const val MIN_ITERATIONS = 100_000
    const val MAX_ITERATIONS = 5_000_000
    private const val SALT_BYTES = 16
    private const val IV_BYTES = 12
    private const val TAG_BYTES = 16
    private val AAD = "$FORMAT:$VERSION".toByteArray(Charsets.US_ASCII)

    /** Stable codes, identical to the extension's error.code values. */
    class CryptoException(val code: String) : Exception(code)

    data class Envelope(val iterations: Int, val salt: ByteArray, val iv: ByteArray, val data: ByteArray)

    private fun key(passphrase: String, salt: ByteArray, iterations: Int): SecretKeySpec {
        if (passphrase.isBlank()) throw CryptoException("passphraseEmpty")
        val chars = Normalizer.normalize(passphrase, Normalizer.Form.NFC).toCharArray()
        val spec = PBEKeySpec(chars, salt, iterations, 256)
        try {
            val raw = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
            return SecretKeySpec(raw, "AES")
        } finally {
            spec.clearPassword()
            chars.fill('\u0000')
        }
    }

    /** Pure: build the envelope JSON text. salt/iv are injectable for fixed test vectors. */
    fun encrypt(
        plaintext: String,
        passphrase: String,
        iterations: Int = ITERATIONS,
        salt: ByteArray = ByteArray(SALT_BYTES).also { SecureRandom().nextBytes(it) },
        iv: ByteArray = ByteArray(IV_BYTES).also { SecureRandom().nextBytes(it) }
    ): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(passphrase, salt, iterations), GCMParameterSpec(TAG_BYTES * 8, iv))
        cipher.updateAAD(AAD)
        val sealed = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val b64 = Base64.getEncoder()
        return "{\"format\":\"$FORMAT\",\"v\":$VERSION," +
            "\"kdf\":{\"name\":\"PBKDF2-SHA256\",\"iterations\":$iterations,\"salt\":\"${b64.encodeToString(salt)}\"}," +
            "\"cipher\":{\"name\":\"AES-GCM-256\",\"iv\":\"${b64.encodeToString(iv)}\"}," +
            "\"data\":\"${b64.encodeToString(sealed)}\"}"
    }

    /** Decrypt already-parsed envelope fields. Throws CryptoException with a stable code. */
    fun decrypt(envelope: Envelope, passphrase: String, minIterations: Int = MIN_ITERATIONS): String {
        if (envelope.iterations < minIterations || envelope.iterations > MAX_ITERATIONS ||
            envelope.salt.size != SALT_BYTES || envelope.iv.size != IV_BYTES || envelope.data.size < TAG_BYTES
        ) throw CryptoException("invalidEnvelope")
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                key(passphrase, envelope.salt, envelope.iterations),
                GCMParameterSpec(TAG_BYTES * 8, envelope.iv)
            )
            cipher.updateAAD(AAD)
            return String(cipher.doFinal(envelope.data), Charsets.UTF_8)
        } catch (e: GeneralSecurityException) {
            throw CryptoException("wrongPassphraseOrCorrupt")
        }
    }
}
