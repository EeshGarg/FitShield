package com.usha.fitshield

/**
 * Pure decision logic for the FossFit workout bridge: no Android types, so the
 * `:logic` harness can exercise it on a plain JVM.
 *
 * Everything the page hands the native side is hostile input until it passes here.
 */
internal object WorkoutRules {

    /** A rest-end time in the past (or now) is rejected; so is one further out than this. */
    const val MAX_REST_AHEAD_MS: Long = 60L * 60L * 1000L   // 1 hour

    /** Largest text a page may ask to save, in UTF-8 bytes. */
    const val MAX_SAVE_BYTES: Int = 5 * 1024 * 1024         // 5 MB

    const val MAX_NAME_LENGTH: Int = 100
    const val MAX_NOTIFICATION_TEXT: Int = 120

    /** mime type -> extensions a file of that type may carry. */
    val MIME_EXTENSIONS: Map<String, Set<String>> = mapOf(
        "application/json" to setOf("json"),
        "text/csv" to setOf("csv"),
        "text/plain" to setOf("txt", "text")
    )

    private val NAME_PATTERN = Regex("^[A-Za-z0-9][A-Za-z0-9 ._-]*$")

    const val REST_CANCEL: Long = 0L

    sealed class Rest {
        object Cancel : Rest()
        data class Schedule(val endsAtEpochMs: Long) : Rest()
        object Invalid : Rest()
    }

    /** 0 cancels; a time in (now, now + 1h] schedules; anything else is invalid. */
    fun classifyRest(endsAtEpochMs: Long, nowEpochMs: Long): Rest = when {
        endsAtEpochMs == REST_CANCEL -> Rest.Cancel
        endsAtEpochMs <= nowEpochMs -> Rest.Invalid
        endsAtEpochMs - nowEpochMs > MAX_REST_AHEAD_MS -> Rest.Invalid   // also safe against overflow: both positive
        else -> Rest.Schedule(endsAtEpochMs)
    }

    fun isAllowedMime(mime: String?): Boolean = mime != null && mime in MIME_EXTENSIONS

    /**
     * True for a plain file name: 1..[MAX_NAME_LENGTH] characters from letters, digits,
     * space, dot, underscore and hyphen; starting with a letter or digit; no ".."; and an
     * extension that matches [mime]. No path separators can ever pass.
     */
    fun isValidFileName(name: String?, mime: String?): Boolean {
        if (name == null || !isAllowedMime(mime)) return false
        if (name.length !in 1..MAX_NAME_LENGTH) return false
        if (!NAME_PATTERN.matches(name) || name.contains("..") || name.endsWith(".") || name.endsWith(" ")) return false
        val dot = name.lastIndexOf('.')
        if (dot < 1) return false
        return name.substring(dot + 1).lowercase() in MIME_EXTENSIONS.getValue(mime!!)
    }

    /** UTF-8 size check that never allocates the encoded copy of an oversized string. */
    fun isWithinSaveLimit(text: String?): Boolean {
        if (text == null) return false
        if (text.length > MAX_SAVE_BYTES) return false          // at least 1 byte per char
        var bytes = 0L
        var i = 0
        while (i < text.length) {
            val c = text[i]
            bytes += when {
                c.code < 0x80 -> 1
                c.code < 0x800 -> 2
                Character.isHighSurrogate(c) && i + 1 < text.length && Character.isLowSurrogate(text[i + 1]) -> { i++; 4 }
                else -> 3
            }
            if (bytes > MAX_SAVE_BYTES) return false
            i++
        }
        return true
    }

    /** Notification text from the page: control characters dropped, trimmed, capped; blank -> [fallback]. */
    fun sanitizeNotificationText(text: String?, fallback: String): String {
        val cleaned = (text ?: "").filter { !it.isISOControl() }.trim()
        if (cleaned.isEmpty()) return fallback
        return if (cleaned.length > MAX_NOTIFICATION_TEXT) cleaned.substring(0, MAX_NOTIFICATION_TEXT) else cleaned
    }
}
