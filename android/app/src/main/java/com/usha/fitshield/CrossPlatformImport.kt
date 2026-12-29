package com.usha.fitshield

/**
 * Pure mapping between the extension's backup shapes and Android's, so a backup made
 * on one platform imports honestly on the other. No Android and no org.json in here:
 * the caller (MainActivity.importSettingsFrom) turns JSON into these plain types, and
 * LogicTests runs this on a plain JVM.
 *
 * The rule for anything that does not map exactly is to fail toward MORE blocking and
 * to say so ([Flat.carried] false), never to turn into a different window or colour set
 * that is then counted as imported.
 */
object CrossPlatformImport {

    /** fitshield-core MAX_CUSTOM_SITES. */
    const val MAX_CUSTOM_SITES = 500

    /** fitshield-core CUSTOM_LIMITS.total: the engine keeps only this many custom alternatives. */
    const val MAX_CUSTOM_ALTERNATIVES = 60

    /**
     * [park]: indices past the cap that would otherwise be discarded. [overLimit]: the file
     * holds more distinct usable sites than the cap.
     */
    class SiteSplit(val park: List<Int>, val overLimit: Boolean)

    /**
     * Which entries of an imported customSites list are past the cap and must be kept aside
     * (extension/blocklist-records.js keepRefusedSites). [domains] is one per file entry, null
     * when the entry names none. An entry repeating a kept domain loses nothing; only an exact
     * repeat (case and edge spaces aside) counts, so this never parks less than it should.
     */
    fun splitCustomSites(domains: List<String?>): SiteSplit {
        val keys = domains.map { d -> d?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } }
        val kept = keys.take(MAX_CUSTOM_SITES).filterNotNull().toHashSet()
        val park = (MAX_CUSTOM_SITES until keys.size).filter { keys[it] == null || keys[it] !in kept }
        val usable = keys.filterNotNull().filter { k -> '.' in k && k.none { it.isWhitespace() } }.toHashSet()
        return SiteSplit(park, usable.size > MAX_CUSTOM_SITES)
    }

    /**
     * The order in which a list longer than [max] is handed to the cap, as indices: the first
     * [max] usable distinct entries, then every other one, to be parked. The cap counts accepted
     * entries (fitshield-core normalizeCustomSites), not raw ones. [keys] is one per entry, null
     * when it is unusable; [blank] entries hold nothing and are left out, as are repeats of an
     * accepted key.
     */
    fun capOrder(keys: List<String?>, blank: List<Boolean>, max: Int): List<Int> {
        val accepted = LinkedHashMap<String, Int>()
        val rest = ArrayList<Int>()
        for (i in keys.indices) {
            val key = keys[i]
            when {
                blank[i] -> Unit
                key == null -> rest.add(i)
                key in accepted -> Unit
                accepted.size < max -> accepted[key] = i
                else -> rest.add(i)
            }
        }
        return accepted.values + rest
    }

    /**
     * The domain the extension would block for [value], or null when it would refuse it
     * (fitshield-core parseCustomDomain; public suffixes are kept there, so they count here).
     */
    fun domainKey(value: String?): String? {
        val text = value?.trim()?.lowercase() ?: return null
        val rest = text.replace(Regex("^[a-z][a-z0-9+.-]*://"), "")
        val ends = if (rest != text) charArrayOf('/', '\\', '?', '#') else charArrayOf('/', '?', '#')
        fun strip(h: String) = h.replace(Regex("^(?:www\\.)+"), "").trim('.')
        var host = rest.split(*ends)[0].substringAfterLast('@').replace(Regex(":\\d*$"), "")
        host = strip(if (host.length > 2048) "" else host)
        if (host.any { it.code > 127 }) {
            host = strip(runCatching { java.net.IDN.toASCII(host).lowercase() }.getOrNull() ?: return null)
        }
        val labels = host.split('.')
        val label = Regex("[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?")
        val tld = Regex("[a-z]{2,}|xn--[a-z0-9-]+")
        return host.takeIf {
            it.length <= 253 && labels.size >= 2 && labels.all { l -> label.matches(l) } && tld.matches(labels.last())
        }
    }

    /** One extension schedule window. [days] null means the window did not say (= every day). */
    class Window(val days: List<Int>?, val start: String?, val end: String?)

    /**
     * The flat trio Android's AppBlockPolicy reads. [start]/[end] are null when the
     * existing device values must be left alone. [carried] is false when the structured
     * schedule could not be represented, in which case [enabled] is false (schedule off =
     * blocked all day), which can never block less than any window could.
     */
    class Flat(val enabled: Boolean, val start: String?, val end: String?, val carried: Boolean) {
        override fun equals(other: Any?) = other is Flat && enabled == other.enabled &&
            start == other.start && end == other.end && carried == other.carried
        override fun hashCode() = ((enabled.hashCode() * 31 + (start?.hashCode() ?: 0)) * 31 + (end?.hashCode() ?: 0)) * 31 + carried.hashCode()
        override fun toString() = "Flat($enabled,$start,$end,carried=$carried)"
    }

    private fun clock(text: String?): String? {
        val minutes = Schedule.parseMinutes(text ?: return null) ?: return null
        return "%02d:%02d".format(minutes / 60, minutes % 60)
    }

    /** core's normalizeDays: distinct 0..6, sorted; nothing usable means every day. */
    private fun days(raw: List<Int>?): List<Int> {
        val d = raw?.filter { it in 0..6 }?.distinct()?.sorted() ?: emptyList()
        return if (d.isEmpty()) (0..6).toList() else d
    }

    /**
     * core normalizeSchedule + scheduleToLegacy, mirrored. A window whose times do not
     * parse is dropped (as core does); mode "windows" with none left is "always".
     */
    fun scheduleToFlat(mode: String?, windows: List<Window?>): Flat {
        data class W(val days: List<Int>, val start: String, val end: String)
        val valid = windows.filterNotNull().mapNotNull { w ->
            val s = clock(w.start)
            val e = clock(w.end)
            if (s == null || e == null) null else W(days(w.days), s, e)
        }
        val single = valid.singleOrNull()?.takeIf { it.days.size == 7 }
        if (mode != "windows" || valid.isEmpty()) {
            // Always blocking: exact. Keep the hours of a lone daily window so the toggle restores them.
            return Flat(false, single?.start, single?.end, true)
        }
        if (single != null) return Flat(true, single.start, single.end, true)
        return Flat(false, null, null, false)
    }

    /**
     * Extension `theme` colours -> Android `themeColors` fields (bg, panel, text, accent,
     * radius). Only hex colours map (Android rejects rgb()/hsl()), and the Android theme
     * UI ignores a colour set without a background, so null (not carried) when [bg] is not
     * hex. [radius] is clamped to Android's 0..48.
     */
    fun themeColors(bg: String?, panel: String?, text: String?, accent: String?, radius: Double?): Map<String, Any>? {
        val hex = Regex("^#[0-9a-fA-F]{3,8}$")
        if (bg == null || !hex.matches(bg)) return null
        val out = LinkedHashMap<String, Any>()
        out["bg"] = bg
        panel?.takeIf { hex.matches(it) }?.let { out["panel"] = it }
        text?.takeIf { hex.matches(it) }?.let { out["text"] = it }
        accent?.takeIf { hex.matches(it) }?.let { out["accent"] = it }
        radius?.takeIf { it.isFinite() }?.let { out["radius"] = Math.round(it.coerceIn(0.0, 48.0)) }
        return out
    }
}
