"use strict";

// minSdk is 26 and there is no core library desugaring. A platform member added
// after API 26 compiles against compileSdk 36 and passes the JVM tests, then
// throws NoSuchMethodError on an older phone. This is the Gradle-free companion
// to Android lint's fatal NewApi: a deny-list over every Kotlin source, with
// levels taken from platforms/android-36/data/api-versions.xml.
//
// It matches text, not types, so only spellings that cannot be a Kotlin stdlib
// call are listed. Kotlin's isBlank, repeat, readBytes and toList() on Kotlin
// collections are the stdlib's own and are fine.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = path.join(__dirname, "..", "android", "app");
const gradle = fs.readFileSync(path.join(app, "build.gradle"), "utf8");
const minSdk = Number(/^\s*minSdk\s+(\d+)/m.exec(gradle)[1]);

// [name, API level that added it, pattern, sample the pattern must match]
const DENIED = [
  // java.time
  ["LocalDate.ofInstant", 34, /\bLocalDate\s*\.\s*ofInstant\b/, "LocalDate.ofInstant(i, z)"],
  ["LocalTime.ofInstant", 31, /\bLocalTime\s*\.\s*ofInstant\b/, "LocalTime.ofInstant(i, z)"],
  ["LocalDate.EPOCH", 34, /\bLocalDate\s*\.\s*EPOCH\b/, "LocalDate.EPOCH"],
  ["LocalDate.datesUntil", 34, /\.\s*datesUntil\s*\(/, "a.datesUntil(b)"],
  ["toEpochSecond(date or time, offset)", 31, /\.\s*toEpochSecond\s*\([^()]*,/, "t.toEpochSecond(d, o)"],
  ["Duration.toXxxPart", 31, /\.\s*to(Days|Hours|Minutes|Seconds|Millis|Nanos)Part\b/, "d.toHoursPart()"],
  ["Duration.toSeconds", 31, /\bduration\w*\s*\.\s*toSeconds\s*\(/i, "duration.toSeconds()"],
  ["Duration.truncatedTo", 31, /\bduration\w*\s*\.\s*truncatedTo\s*\(/i, "duration.truncatedTo(u)"],
  // Collections and Optional
  ["List/Set/Map.of", 30, /\b(List|Set|Map)\s*\.\s*(of|ofEntries)\s*\(/, "java.util.List.of(1)"],
  ["List/Set/Map.copyOf", 31, /\b(List|Set|Map)\s*\.\s*copyOf\s*\(/, "Set.copyOf(x)"],
  // With compileSdk 35+ these bind to the Java members, not the Kotlin extensions.
  ["removeFirst/removeLast (use removeAt)", 35, /\.\s*remove(First|Last)\s*\(\s*\)/, "list.removeLast()"],
  ["getFirst/getLast (use first()/last())", 35, /\.\s*get(First|Last)\s*\(\s*\)/, "list.getFirst()"],
  ["reversed() (use asReversed())", 35, /\.\s*reversed\s*\(\s*\)/, "list.reversed()"],
  ["Optional.orElseThrow()", 33, /\.\s*orElseThrow\s*\(\s*\)/, "o.orElseThrow()"],
  ["Stream.toList", 34, /\.\s*stream\s*\(\s*\)[^;{}]{0,200}?\.\s*toList\s*\(\s*\)/, "x.stream()\n.map(f)\n.toList()"],
  ["Collectors.toUnmodifiable*", 33, /\bCollectors\s*\.\s*toUnmodifiable\w+/, "Collectors.toUnmodifiableList()"],
  ["Predicate.not", 33, /\bPredicate\s*\.\s*not\s*\(/, "Predicate.not(p)"],
  // java.lang, java.io, java.net, java.nio
  ["java.lang.String Java 11 member", 33,
    /java\.lang\.String\b[^\n]*\.\s*(isBlank|strip|stripLeading|stripTrailing|repeat|lines)\s*\(/,
    "(s as java.lang.String).strip()"],
  ["Math.absExact", 34, /\bMath\s*\.\s*absExact\b/, "Math.absExact(x)"],
  ["Math.clamp/floorDivExact", 35, /\bMath\s*\.\s*(clamp|floorDivExact)\b/, "Math.clamp(a, b, c)"],
  ["Objects.requireNonNullElse/checkIndex", 30, /\bObjects\s*\.\s*(requireNonNullElse\w*|checkIndex)\b/, "Objects.checkIndex(1, 2)"],
  ["Arrays.mismatch", 33, /\bArrays\s*\.\s*mismatch\b/, "Arrays.mismatch(a, b)"],
  ["InputStream/Reader bulk read", 33,
    /\.\s*(readAllBytes|readNBytes|transferTo|skipNBytes|nullInputStream|writeBytes)\s*\(/,
    "stream.readNBytes(10)"],
  ["URLDecoder/URLEncoder with a Charset", 33,
    /\bURL(De|En)coder\s*\.\s*(de|en)code\s*\([^\n]*,\s*(Standard)?Charsets\b/,
    "URLDecoder.decode(s, Charsets.UTF_8)"],
  ["Files.readString/writeString", 33, /\bFiles\s*\.\s*(readString|writeString|mismatch)\b/, "Files.readString(p)"],
  ["Path.of", 34, /\bPath\s*\.\s*of\s*\(/, "Path.of(\"a\")"],
  // android.*
  ["setShowWhenLocked/setTurnScreenOn", 27, /\b(setShowWhenLocked|setTurnScreenOn)\s*\(/, "setShowWhenLocked(true)"],
  ["getInstallSourceInfo", 30, /\.\s*getInstallSourceInfo\s*\(/, "pm.getInstallSourceInfo(p)"],
  ["Window.insetsController", 30, /\bwindow\s*\??\.\s*(insetsController|setDecorFitsSystemWindows)\b/, "window.insetsController"],
  ["RECEIVER_(NOT_)EXPORTED", 33, /\bRECEIVER_(NOT_)?EXPORTED\b/, "Context.RECEIVER_NOT_EXPORTED"],
  ["PackageManager *Flags.of", 33, /\b(PackageInfo|ApplicationInfo|ComponentInfo|ResolveInfo)Flags\b/, "PackageManager.PackageInfoFlags.of(0)"],
  ["typed Intent/Bundle parcelable getter", 33,
    /\bget(Parcelable|Serializable)\w*\s*\([^()\n]*::\s*class/,
    "intent.getParcelableExtra(k, Uri::class.java)"],
  ["onBackInvokedDispatcher", 33, /\bonBackInvokedDispatcher\b/, "onBackInvokedDispatcher.register()"]
];

// Uses behind a Build.VERSION.SDK_INT check. The check must sit within the few
// lines above the call and name a level at least as new as the member.
const GUARDED = [
  { file: "WebAppBridge.kt", name: "getInstallSourceInfo" },
  { file: "FitShieldAccessibilityService.kt", name: "RECEIVER_(NOT_)EXPORTED" }
];
const GUARD_WINDOW = 4;
const VERSION_CODES = { O_MR1: 27, P: 28, Q: 29, R: 30, S: 31, S_V2: 32, TIRAMISU: 33, UPSIDE_DOWN_CAKE: 34, VANILLA_ICE_CREAM: 35 };

function kotlin(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return kotlin(file);
    return /\.kts?$/.test(entry.name) ? [file] : [];
  });
}

// Blanks comments, keeping line numbers. Strings are matched so that "//" inside
// one does not hide the rest of the line.
function stripComments(source) {
  return source.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (token) => (token.startsWith("/") ? token.replace(/[^\n]/g, " ") : token)
  );
}

function guarded(lines, index, level) {
  const above = lines.slice(Math.max(0, index - GUARD_WINDOW), index + 1).join("\n");
  return [...above.matchAll(/SDK_INT\s*>=\s*(?:(?:android\.os\.)?Build\.VERSION_CODES\.)?(\w+)/g)]
    .some((m) => (VERSION_CODES[m[1]] || Number(m[1])) >= level);
}

test("every deny-list pattern matches its own sample", () => {
  for (const [name, , pattern, sample] of DENIED) assert.match(sample, pattern, name);
});

test("no Kotlin source calls a platform member newer than minSdk unguarded", () => {
  const files = kotlin(path.join(app, "src"));
  assert.ok(files.length > 30, "Kotlin sources not found");

  const found = [];
  const used = new Set();
  for (const file of files) {
    const code = stripComments(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
    const lines = code.split("\n");
    for (const [name, level, pattern] of DENIED) {
      if (level <= minSdk) continue;
      for (const match of code.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
        const index = code.slice(0, match.index).split("\n").length - 1;
        const allowed = GUARDED.find((g) => g.file === path.basename(file) && g.name === name);
        if (allowed && guarded(lines, index, level)) used.add(allowed);
        else found.push(`${path.basename(file)}:${index + 1} ${name} (API ${level}, minSdk ${minSdk})`);
      }
    }
  }
  assert.deepEqual(found, []);
  assert.deepEqual(GUARDED.filter((g) => !used.has(g)), [], "stale allowance in GUARDED");
});

test("Android lint fails the build on NewApi", () => {
  const lint = /^\s*lint\s*\{([^}]*)\}/m.exec(gradle);
  assert.ok(lint, "android/app/build.gradle has no lint block");
  assert.match(lint[1], /\babortOnError\s+true\b/);
  assert.match(lint[1], /\bcheckReleaseBuilds\s+true\b/);
  assert.match(lint[1], /\bfatal\s+'NewApi'/);
});

// Not an API-level rule: it lives here because this round adds one test file.
// `legacy` holds data this build cannot use, so an import adds to it.
test("native import merges `legacy` instead of replacing it", () => {
  const source = (name) =>
    stripComments(fs.readFileSync(path.join(app, "src", "main", "java", "com", "usha", "fitshield", name), "utf8"));
  const activity = source("MainActivity.kt");
  assert.match(activity, /if \(k != "legacy"\) editor\.putString\(k, v\)/);
  assert.match(activity, /SettingsJson\.mergeLegacy\(runCatching \{ prefs\.getString\(k, null\) \}, v\)/);

  const merge = /fun mergeLegacy\([\s\S]*?\n    \}/.exec(source("SettingsJson.kt"));
  assert.ok(merge, "SettingsJson.mergeLegacy is missing");
  // An unreadable or non-object value on either side leaves the stored one alone.
  assert.match(merge[0], /if \(stored\.isFailure\) return null/);
  assert.match(merge[0], /JSONObject\(incoming\) \}\.getOrNull\(\) \?: return null/);
  assert.match(merge[0], /JSONObject\(text\) \}\.getOrNull\(\) \?: return null/);
  // Stored customSites come first, deduped; other stored keys survive.
  assert.match(merge[0], /listOf\(merged\.opt\("customSites"\), added\.opt\("customSites"\)\)/);
  assert.match(merge[0], /added\.keys\(\)\.forEach \{ merged\.put\(it, added\.get\(it\)\) \}/);
});
