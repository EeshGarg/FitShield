#!/usr/bin/env node
"use strict";
/**
 * Enforce the development governance in development-policy.json.
 *
 * This exists because prose did not hold. A session ended with seven fixable
 * findings open and wrote a report saying so, because three separate
 * instructions actively invited that: the agent report template had a "deferred
 * items … for a later pass" section, the QA command demanded a terminal
 * SHIP / DO NOT SHIP call, and there was no authoritative governance file at all.
 *
 * So the rules are data now, and this checks that the repository still agrees
 * with them:
 *
 *   1. the policy file and CLAUDE.md both exist and stay in step;
 *   2. every agent definition the policy requires is present;
 *   3. no instruction file re-introduces a terminal verdict or a deferral bucket;
 *   4. an acceptance report cannot claim completion while its own
 *      repository-local queue is non-empty;
 *   5. "probably fixed" never appears as a verification outcome.
 *
 *   node tools/policy-audit.js
 */

const fs = require("fs");
const path = require("path");
const { Reporter, runCli } = require("./lib/report.js");

const ROOT = path.join(__dirname, "..");
const POLICY_FILE = path.join(ROOT, "development-policy.json");
const GOVERNANCE_FILE = path.join(ROOT, "CLAUDE.md");
const REPORT_FILE = path.join(ROOT, "docs", "history", "SKEPTICAL_BUYER_ACCEPTANCE_REPORT.md");
const AGENTS_DIR = path.join(ROOT, ".claude", "agents");

// Instruction files that must not re-introduce a stopping condition. The
// specialist agent definitions in `.claude/agents/` are tracked in git and
// required by CLAUDE.md section 4, so a missing directory is an error (checked
// in step 2); `.claude/commands` and `.claude/templates` are local-only and are
// scanned only when present.
function instructionFiles() {
  const files = [GOVERNANCE_FILE, path.join(ROOT, "CONTRIBUTING.md")];

  [path.join(ROOT, ".claude", "commands"), path.join(ROOT, ".claude", "templates"), AGENTS_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      return;
    }

    fs.readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .forEach((name) => files.push(path.join(dir, name)));
  });

  return files.filter((file) => fs.existsSync(file));
}

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, "/");

/**
 * A heading that opens a bucket for work that is still doable here.
 * Matched as a HEADING only — prose that merely names the concept (this file, or
 * a rule that forbids it) must not trip the audit, or the rule could never be
 * written down.
 */
function deferralHeadings(text, policy) {
  const out = [];

  text.split(/\r?\n/).forEach((line, index) => {
    const heading = /^#{1,6}\s+(.*)$/.exec(line.trim());

    if (!heading) {
      return;
    }

    const title = heading[1].replace(/[*_`:]/g, "").trim();

    policy.forbidden_report_sections.forEach((banned) => {
      if (new RegExp(`^${banned}\\b`, "i").test(title)) {
        out.push({ line: index + 1, title });
      }
    });
  });

  return out;
}

// `paths` lets the tests point the queue checks at a temporary directory.
// Without it they read the live .queue.json and .queue.closures/, so a lane
// landing a closure while the suite runs would fail tests that have nothing to
// do with it — the tests would be asserting against a moving tree rather than
// against a fixture. Production callers pass nothing and get the repo root.
function policyAudit(paths = {}) {
  // Tests pass fixture paths here; they must never overwrite the real files.
  const agentsDir = paths.agentsDir || AGENTS_DIR;
  const reportFile = paths.reportFile || REPORT_FILE;
  const reporter = new Reporter("Development governance");

  if (!fs.existsSync(POLICY_FILE)) {
    reporter.fail("development-policy.json is missing — the governance rules have no machine-readable form");
    return reporter;
  }

  const policy = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));

  // --- 1. the two governance sources exist and agree ------------------------
  if (!fs.existsSync(GOVERNANCE_FILE)) {
    reporter.fail("CLAUDE.md is missing — there is no authoritative governance source");
    return reporter;
  }

  const governance = fs.readFileSync(GOVERNANCE_FILE, "utf8");

  // The ways a session talks itself out of finishing. Shared by the report
  // check and the queue-closure check so a claim that is refused in one place
  // cannot simply be written in the other.
  const FORBIDDEN_CLOSURE_LANGUAGE = [
    /probably\s*fixed/i,
    /not\s+re-?verified/i,
    /likely\s+resolved/i,
    /appears\s+(?:to\s+be\s+)?(?:fixed|resolved)/i,
    /assumed\s+(?:fixed|closed|resolved)/i,
    /should\s+(?:be|now\s+be)\s+(?:fixed|resolved)/i,
    /no\s+longer\s+reproducible\s+\(untested\)/i
  ];

  [
    ["a finding is work", /a finding is work/i],
    ["the no-verdict rule", /terminal verdicts are forbidden/i],
    ["the mandatory-agent rule", /agents are mandatory/i],
    ["the probably-fixed rule", /probably.{0,3}fixed/i]
  ].forEach(([what, pattern]) => {
    if (!pattern.test(governance)) {
      reporter.fail(`CLAUDE.md no longer states ${what}`);
    }
  });

  if (!governance.includes("development-policy.json")) {
    reporter.fail("CLAUDE.md must point at development-policy.json, or the two will drift");
  }

  ["repository_local_open_findings_must_be_zero", "report_requires_local_queue_empty", "terminal_negative_verdicts_forbidden", "probably_fixed_counts_as_open"].forEach((flag) => {
    if (policy.completion[flag] !== true) {
      reporter.fail(`policy completion.${flag} must be true`);
    }
  });

  if (policy.agents.agent_usage_required !== true || policy.agents.maximize_safe_parallelism !== true) {
    reporter.fail("policy must require agent usage and maximum safe parallelism");
  }

  // Doctrine flags and their prose anchors: a rule in the JSON must also be
  // stated in CLAUDE.md, and the other way round.
  const eng = policy.engineering || {};

  [
    ["parallelism_requires_measured_baseline", /measured baseline/i, "the measured-baseline concurrency rule"],
    ["native_linux_toolchain_required", /native linux/i, "the native Linux requirement"],
    ["automation_surfaces_must_be_local_only", /local-only/i, "the local-only automation rule"],
    ["architectural_debt_blocking_work_is_prioritised", /architectural debt/i, "the architectural-debt rule"],
    ["scratch_output_inside_ignored_folders", /ignored folders/i, "the scratch-output rule"]
  ].forEach(([flag, pattern, what]) => {
    if (eng[flag] !== true) {
      reporter.fail(`policy engineering.${flag} must be true`);
    }

    if (!pattern.test(governance)) {
      reporter.fail(`CLAUDE.md no longer states ${what}`);
    }
  });

  if (eng.idle_daemons_left_behind_allowed !== false) {
    reporter.fail("policy engineering.idle_daemons_left_behind_allowed must be false");
  }

  if (eng.adversarial_lane && !governance.includes(eng.adversarial_lane)) {
    reporter.fail(`CLAUDE.md section 4 must list the adversarial lane "${eng.adversarial_lane}"`);
  }

  if (eng.adversarial_lane && !policy.agents.required_agent_definitions.includes(eng.adversarial_lane)) {
    reporter.fail(`the adversarial lane "${eng.adversarial_lane}" must be a required agent definition`);
  }

  if (eng.parallelism_findings_doc && !governance.includes(eng.parallelism_findings_doc)) {
    reporter.fail(`CLAUDE.md must point at ${eng.parallelism_findings_doc}`);
  }

  const tracker = policy.scope && policy.scope.workout_tracker_exploration;

  if (!tracker || tracker.merge_to_main_requires_owner_decision !== true || tracker.branches_only !== "rapid-fire/") {
    reporter.fail("policy scope.workout_tracker_exploration must be limited to rapid-fire/ branches and require an owner decision to merge");
  }

  if (!/workout-tracker exploration/i.test(governance) || !/rapid-fire\/\.\.\./.test(governance)) {
    reporter.fail("CLAUDE.md section 6 no longer states the workout-tracker exploration limits");
  }

  const gitignorePath = paths.gitignoreFile || path.join(ROOT, ".gitignore");

  if (fs.existsSync(gitignorePath)) {
    const ignored = fs.readFileSync(gitignorePath, "utf8").split(/\r?\n/).map((line) => line.trim());

    ["/reports/", "/competitors/"].forEach((entry) => {
      if (!ignored.includes(entry)) {
        reporter.fail(`.gitignore must ignore ${entry} (local, non-public working notes)`);
      }
    });
  }

  // --- 2. every required agent definition is registered ---------------------
  if (!fs.existsSync(agentsDir)) {
    reporter.fail(".claude/agents is missing — CLAUDE.md section 4 requires the tracked specialist agent definitions");
  } else {
    const present = fs
      .readdirSync(agentsDir)
      .filter((name) => name.endsWith(".md"))
      .map((name) => name.replace(/\.md$/, ""));

    policy.agents.required_agent_definitions.forEach((agent) => {
      if (!present.includes(agent)) {
        reporter.fail(`agent definition "${agent}" is required by policy but not registered in .claude/agents`);
      }
    });

    reporter.note(`${present.length} agent definition(s) registered`);
  }

  // --- 3. no instruction file re-introduces a stopping condition ------------
  const files = instructionFiles();

  files.forEach((file) => {
    const text = fs.readFileSync(file, "utf8");
    const name = rel(file);

    // A verdict is only a violation when an instruction DEMANDS one. CLAUDE.md
    // and this audit necessarily name them in order to forbid them.
    if (/\b(SHIP|DO NOT SHIP)\b/.test(text) && !/forbidden|never|may not|must not/i.test(text)) {
      reporter.fail(`${name}: demands a terminal SHIP / DO NOT SHIP call`);
    }

    if (/(ranked|rank) (issues )?by severity/i.test(text) && !/fix/i.test(text)) {
      reporter.fail(`${name}: instructs ranking without requiring the work be done`);
    }

    deferralHeadings(text, policy).forEach((hit) => {
      reporter.fail(`${name}:${hit.line}: "${hit.title}" is a bucket for work that should have been finished`);
    });

    // A file that STATES the rule may quote the anti-pattern it forbids —
    // otherwise the rule could never be written down. Carrying the marker
    // phrase is the deliberate, greppable opt-out.
    const statesTheRule = /a finding is work/i.test(text);

    if (/deferred items|for a later pass|pick up next/i.test(text) && !statesTheRule) {
      reporter.fail(`${name}: offers a deferral slot ("deferred items" / "a later pass" / "pick up next")`);
    }
  });

  reporter.note(`${files.length} instruction file(s) checked for stopping conditions`);

  // --- 4. the acceptance report may not ship an open local queue ------------
  if (fs.existsSync(reportFile)) {
    const report = fs.readFileSync(reportFile, "utf8");

    policy.forbidden_terminal_verdicts.forEach((verdict) => {
      // A verdict as a heading or as a bolded standalone line is the pattern
      // that ended the last session.
      const asHeading = new RegExp(`^#{1,6}\\s*(>\\s*)?#*\\s*${verdict}\\s*$`, "im");
      const asBold = new RegExp(`^\\s*(>\\s*)?\\*\\*${verdict}\\*\\*\\s*$`, "im");

      if (asHeading.test(report) || asBold.test(report)) {
        reporter.fail(`the acceptance report states a terminal verdict: "${verdict}"`);
      }
    });

    deferralHeadings(report, policy).forEach((hit) => {
      reporter.fail(`acceptance report:${hit.line}: "${hit.title}" — finish the work instead of listing it`);
    });

    // The report's own declared local count must be zero.
    const declared = /repository[- ]local (?:open )?findings\s*[:|]*\s*\**\s*(\d+)/i.exec(report);

    if (!declared) {
      reporter.fail('the acceptance report must state "Repository-local findings: <n>" so this can be checked');
    } else if (Number(declared[1]) !== 0) {
      reporter.fail(
        `the acceptance report declares ${declared[1]} repository-local finding(s) still open — a report is the consequence of completion, not permission to stop`
      );
    } else {
      reporter.note("acceptance report declares 0 repository-local findings");
    }

    const claimed = FORBIDDEN_CLOSURE_LANGUAGE.find((rx) => rx.test(report));

    if (claimed) {
      reporter.fail(`the acceptance report contains an unverified claim (matched ${claimed})`);
    }
  }

  // --- 5. the work queue, if one is present, must be empty ------------------
  const queueFile = paths.queueFile || path.join(ROOT, ".queue.json");

  if (fs.existsSync(queueFile)) {
    const raw = JSON.parse(fs.readFileSync(queueFile, "utf8"));

    // Closures arrive one file per lane. Six agents editing one .queue.json
    // concurrently silently drop each other's edits — the same file-ownership
    // hazard that cost this project real work once already — so the findings
    // list stays read-only and each lane owns exactly one file in here.
    const closureDir = paths.closureDir || path.join(ROOT, ".queue.closures");
    const closures = new Map();

    if (fs.existsSync(closureDir)) {
      fs.readdirSync(closureDir)
        .filter((name) => name.endsWith(".json"))
        .forEach((name) => {
          const records = JSON.parse(fs.readFileSync(path.join(closureDir, name), "utf8"));

          (Array.isArray(records) ? records : []).forEach((record) => {
            if (!record || !record.id) {
              return;
            }

            if (closures.has(record.id)) {
              reporter.fail(`${record.id} is claimed closed by two lanes (${closures.get(record.id).lane}, ${name})`);
              return;
            }

            closures.set(record.id, { ...record, lane: name });
          });
        });
    }

    const queue = raw.map((item) => (item && closures.has(item.id) ? { ...item, ...closures.get(item.id) } : item));
    const stray = [...closures.keys()].filter((id) => !raw.some((item) => item && item.id === id));

    if (stray.length > 0) {
      reporter.fail(`closure record(s) for unknown finding(s): ${stray.join(", ")}`);
    }

    const open = queue.filter((item) => item && item.status !== "closed");

    // Closing an item used to cost one word. `status: "closed"` was the whole
    // check, so the cheapest way to empty the queue was to assert that it was
    // empty — which is the failure mode this whole audit exists to prevent.
    // A closed item now has to carry how it was proven and where the proof
    // lives, and the prose has to survive the same forbidden-language check
    // the report does, so "probably fixed" cannot be laundered through here.
    const closed = queue.filter((item) => item && item.status === "closed");
    const unproven = [];

    closed.forEach((item) => {
      const how = typeof item.verification === "string" ? item.verification.trim() : "";
      const where = item.commit || item.test || item.evidenceAfter;

      if (how.length < 40) {
        unproven.push(`${item.id}: no verification narrative (how was it proven?)`);
        return;
      }

      if (!where) {
        unproven.push(`${item.id}: verified but unanchored — needs a commit, test, or evidenceAfter`);
        return;
      }

      const weasel = FORBIDDEN_CLOSURE_LANGUAGE.find((rx) => rx.test(how));

      if (weasel) {
        unproven.push(`${item.id}: closure prose matches forbidden language ${weasel}`);
      }
    });

    if (unproven.length > 0) {
      reporter.fail(
        `${unproven.length} queue item(s) claim closure without proof:\n      ${unproven.join("\n      ")}`
      );
    }

    if (open.length > 0) {
      reporter.note(`${open.length} item(s) still open in .queue.json — the session is not finished`);
    } else {
      reporter.note(`work queue empty (${queue.length} closed, each with verification and an anchor)`);
    }
  }

  return reporter;
}

module.exports = policyAudit;

if (require.main === module) {
  runCli(policyAudit);
}
