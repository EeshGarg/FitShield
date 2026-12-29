"use strict";
/*
 * The file list of a source snapshot that has no git to ask: a deterministic
 * walk that leaves out what the repository's root .gitignore leaves out, so an
 * unpacked snapshot is listed much as `git ls-files` would list a checkout.
 */
const fs = require("fs");
const path = require("path");

// Never listed, whatever .gitignore says: a snapshot may have lost that file,
// and private folders must not travel.
const PRIVATE_TOP = new Set([".local", "releases", "site", "engine-mirror", "reports", "competitors"]);
const NEVER = new Set([".git", "node_modules", "dist", ".test-results"]);

/** True for the errors of a file held open by another process, or not permitted. */
const isUnreadable = (error) => ["EBUSY", "EPERM", "EACCES"].includes(error && error.code);

function globSource(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    const set = c === "[" ? /^\[(!?)([^\]]+)\]/.exec(glob.slice(i)) : null;
    if (glob.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (set) {
      out += `[${set[1] ? "^" : ""}${set[2].replace(/\\/g, "\\\\")}]`;
      i += set[0].length - 1;
    } else out += c.replace(/[.+^${}()|[\]\\]/, "\\$&");
  }
  return out;
}

/** .gitignore text to rules, in file order. */
function parseIgnore(text) {
  const rules = [];
  for (let line of text.split("\n")) {
    line = line.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    // A slash anywhere but the end ties the pattern to the .gitignore's folder.
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    rules.push({ negated, dirOnly, re: new RegExp(`${anchored ? "^" : "(?:^|/)"}${globSource(line)}$`) });
  }
  return rules;
}

/** As in git, the last matching rule decides. */
function isIgnored(rules, rel, isDir) {
  let ignored = false;
  for (const rule of rules) {
    if ((isDir || !rule.dirOnly) && rule.re.test(rel)) ignored = !rule.negated;
  }
  return ignored;
}

function readRules(root) {
  try {
    return parseIgnore(fs.readFileSync(path.join(root, ".gitignore"), "utf8"));
  } catch (error) {
    // Anything but "there is none" stops here: copying without the rules could
    // take private material along.
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * { files, unreadable }: repository-relative paths in a stable order, and the
 * folders that could not be listed (each with a trailing "/" and its code).
 */
function walkRepository(root) {
  const rules = readRules(root);
  const files = [];
  const unreadable = [];
  const visit = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch (error) {
      if (!rel || !isUnreadable(error)) throw error;
      unreadable.push({ rel: `${rel}/`, code: error.code });
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const next = rel ? `${rel}/${e.name}` : e.name;
      const isDir = e.isDirectory();
      if (NEVER.has(e.name) || (!rel && isDir && PRIVATE_TOP.has(e.name)) || isIgnored(rules, next, isDir)) continue;
      if (isDir) visit(next);
      else if (e.isFile()) files.push(next);
    }
  };
  visit("");
  return { files, unreadable };
}

module.exports = { walkRepository, parseIgnore, isIgnored, isUnreadable };
