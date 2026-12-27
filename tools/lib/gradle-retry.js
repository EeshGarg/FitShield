"use strict";
/**
 * Bounded retry for the dependency-resolution phase of a Gradle run.
 *
 * A dependency download can fail for reasons that have nothing to do with the
 * code ("Could not resolve com.google.errorprone:error_prone_annotations:2.3.1"
 * when a mirror hiccups). Re-running the whole job by hand costs ten minutes;
 * retrying a real compile or test failure into green would be worse. So the
 * decision is a pure function: retry ONLY when the output shows a resolution or
 * network failure and shows no compile, test or build-script failure. Anything
 * else, and any run that exhausts its attempts, fails with Gradle's own status.
 */
const path = require("path");
const { spawnSync } = require("child_process");

const MAX_ATTEMPTS = 3; // the first run plus at most two retries
const BACKOFF_MS = [15000, 45000];
const TAIL_BYTES = 256 * 1024;

// Failures that mean "the code is wrong". Their presence vetoes a retry even if
// a resolution message also appears (a real defect must never be retried away).
const CODE_FAILURE = [
  /^e: .*\.kt\b/m,                                  // Kotlin compiler error
  /error: .*\.java\b|\.java:\d+: error:/m,          // javac error
  /\d+ tests? completed, \d+ failed/i,              // Gradle test summary
  /There were failing tests/i,
  /FAILED$/m,                                       // per-test "... FAILED"
  /Compilation error/i,
  /Script compilation error|A problem occurred evaluating (root project|project)/i,
  /Unresolved reference/i,
  /Android resource (linking|compilation) failed/i,
];

// Failures that mean "the network or a repository let us down".
const TRANSIENT = [
  /Could not resolve (all )?(files|dependencies)?\s*[\w.:-]*/i,
  /Could not (GET|HEAD|download) '?https?:/i,
  /Could not (GET|HEAD) /,
  /Could not resolve [\w.-]+:[\w.-]+:[\w.${}+-]+/,
  /Could not download [\w.-]+/,
  /Read timed out|Connect timed out|Connection (reset|refused)|Remote host terminated|Premature end of Content-Length/i,
  /Received status code (429|5\d\d) from server/i,
  /Network is unreachable|UnknownHostException|SocketTimeoutException|SSLHandshakeException|Software caused connection abort/i,
  /Timeout of \d+ms reached while|Failed to (download|resolve|get)/i,
  /Could not install Gradle distribution/i,
];

/** Pure: is this failed run's output a transient resolution/network failure? */
function classifyFailure(output) {
  const text = String(output == null ? "" : output);
  const codeHit = CODE_FAILURE.find((re) => re.test(text));
  if (codeHit) return { transient: false, reason: `code failure (${codeHit})` };
  const netHit = TRANSIENT.find((re) => re.test(text));
  if (netHit) return { transient: true, reason: `resolution/network failure (${netHit})` };
  return { transient: false, reason: "failure is not a dependency-resolution error" };
}

/**
 * Pure: what to do after attempt number `attempt` (1-based).
 * Returns { action: "done" | "retry" | "fail", reason, delayMs }.
 */
function decide({ status, output, attempt, maxAttempts = MAX_ATTEMPTS, backoffMs = BACKOFF_MS }) {
  if (status === 0) return { action: "done", reason: "succeeded", delayMs: 0 };
  const c = classifyFailure(output);
  if (!c.transient) return { action: "fail", reason: c.reason, delayMs: 0 };
  if (attempt >= maxAttempts) {
    return { action: "fail", reason: `${c.reason}; ${maxAttempts} attempts exhausted`, delayMs: 0 };
  }
  const delayMs = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] || 0;
  return { action: "retry", reason: c.reason, delayMs };
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const GRADLEW_COMMANDS = new Set(["./gradlew", "gradlew"]);
const CMD_SAFE = /^[A-Za-z0-9_.,:=+\/\\@-]+$/;

/**
 * Quote one argument for cmd.exe. Arguments containing a double quote, a
 * percent sign (variable expansion), a bang or a line break cannot be quoted
 * safely for cmd, so they are refused rather than passed through.
 */
function cmdQuote(arg) {
  const s = String(arg);
  if (/["%!\r\n]/.test(s)) {
    throw new Error(`refusing an argument cmd.exe cannot quote safely: ${JSON.stringify(s)}`);
  }
  if (s !== "" && CMD_SAFE.test(s)) return s;
  return `"${s}"`;
}

/**
 * Pure: turn an argv (the command words after `--`) into the spawn options to run.
 *
 * Linux and macOS keep the historical behaviour: the words are joined and run
 * through the shell. On win32 a `./gradlew` or `gradlew` first word becomes
 * `gradlew.bat` in `cwd` (a .bat cannot be spawned directly, so it goes through
 * cmd.exe), and every argument is quoted for cmd so a path such as
 * `C:\Users\Bennyt 2\...` survives. Other win32 commands keep the shell join.
 */
function resolveInvocation(argv, opts = {}) {
  const platform = opts.platform || process.platform;
  const words = argv.map(String);
  if (platform === "win32" && GRADLEW_COMMANDS.has(words[0])) {
    const bat = path.win32.join(String(opts.cwd), "gradlew.bat");
    const line = [cmdQuote(bat), ...words.slice(1).map(cmdQuote)].join(" ");
    return {
      file: opts.comspec || process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
      shell: false,
    };
  }
  return { command: words.join(" "), shell: true };
}

/**
 * Run one invocation (a string through the shell, or a resolveInvocation
 * result), echoing output live while keeping a bounded tail.
 */
function runOnce(invocation, opts) {
  const common = {
    cwd: opts.cwd, env: opts.env,
    stdio: ["inherit", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  };
  const r = typeof invocation === "string"
    ? spawnSync(invocation, { ...common, shell: true })
    : invocation.command !== undefined
      ? spawnSync(invocation.command, { ...common, shell: invocation.shell })
      : spawnSync(invocation.file, invocation.args, {
        ...common, shell: false, windowsVerbatimArguments: !!invocation.windowsVerbatimArguments,
      });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;
  return { status: r.status == null ? 1 : r.status, output: out.slice(-TAIL_BYTES) };
}

/**
 * Run `command` with the bounded retry. `run` and `sleep` are injectable so the
 * loop is testable without Gradle. Returns { status, attempts }.
 */
function runWithRetry(command, opts = {}) {
  const run = opts.run || runOnce;
  const sleep = opts.sleep || sleepSync;
  const log = opts.log || ((m) => console.warn(m));
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const r = run(command, opts);
    const d = decide({
      status: r.status, output: r.output, attempt,
      maxAttempts: opts.maxAttempts, backoffMs: opts.backoffMs,
    });
    if (d.action === "done") return { status: 0, attempts: attempt };
    if (d.action === "fail") {
      log(`\n[gradle-retry] not retrying: ${d.reason}`);
      return { status: r.status, attempts: attempt };
    }
    log(`\n[gradle-retry] attempt ${attempt} failed with a transient failure; retrying in ${d.delayMs / 1000}s (${d.reason})`);
    sleep(d.delayMs);
  }
}

module.exports = {
  classifyFailure, decide, runWithRetry, resolveInvocation, cmdQuote, MAX_ATTEMPTS, BACKOFF_MS,
};
