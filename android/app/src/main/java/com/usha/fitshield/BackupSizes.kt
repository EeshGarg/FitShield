package com.usha.fitshield

/**
 * The import size caps, matching extension/backup.js: a plaintext backup is at most
 * MAX_BYTES (2 MiB); an encrypted envelope may be up to MAX_BYTES * 2 (4 Mi characters),
 * because base64 inflates the ciphertext of a plaintext that is itself within 2 MiB.
 * Android-free so :logic runs it.
 */
object BackupSizes {
    const val MAX_IMPORT_BYTES = 2 * 1024 * 1024
    const val MAX_ENCRYPTED_IMPORT_BYTES = 4 * 1024 * 1024

    /** The byte cap for a file that is (or is not) an encrypted envelope. */
    fun importByteCap(encrypted: Boolean): Int = if (encrypted) MAX_ENCRYPTED_IMPORT_BYTES else MAX_IMPORT_BYTES
}
