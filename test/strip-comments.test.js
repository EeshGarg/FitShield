"use strict";
/**
 * The comment-blind source scans (android.test.js FitShieldCore check,
 * security.test.js external-URL check) must ignore prose but never loosen on
 * code. These tests drive the same helper with hostile snippets.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { stripComments } = require("./helpers/strip-comments");

const usesCore = (src) => /\bFitShieldCore\b/.test(stripComments(src));
const urls = (src) => [...stripComments(src).matchAll(/(?:https?:|mailto:)[^\s"'`)]+/g)].map((m) => m[0]);

test("a real FitShieldCore use in code is still caught", () => {
  assert.equal(usesCore("const r = FitShieldCore.weeklyRecap(x);"), true);
  assert.equal(usesCore("// ok\nwindow.FitShieldCore.init();"), true);
  assert.equal(usesCore("/* c */ FitShieldCore.x(); // tail"), true);
  assert.equal(usesCore("const s = `${FitShieldCore.name}`;"), true);
});

test("a real external URL string in code is still caught", () => {
  assert.deepEqual(urls('const u = "https://x.example/a";'), ["https://x.example/a"]);
  assert.deepEqual(urls("fetch('https://x.example');"), ["https://x.example"]);
  assert.deepEqual(urls("const u = `https://x.example/${id}`;"), ["https://x.example/${id}"]);
  assert.deepEqual(urls('a(1); // c\nconst u = "https://x.example";'), ["https://x.example"]);
});

test("the same text inside line and block comments is ignored", () => {
  assert.equal(usesCore("// uses FitShieldCore.weeklyRecap\nconst a = 1;"), false);
  assert.equal(usesCore("/* FitShieldCore.weeklyRecap\n spans lines */ const a = 1;"), false);
  assert.deepEqual(urls("// see https://x.example\nconst a = 1;"), []);
  assert.deepEqual(urls("/* https://x.example,\n mailto:a@b.c */ const a = 1;"), []);
  assert.deepEqual(urls("const a = 1; // https:, comment"), []);
});

test("// inside a string, template or regex is not a comment start", () => {
  assert.deepEqual(urls('const u = "https://x.example"; const v = 2;'), ["https://x.example"]);
  assert.equal(stripComments("const s = 'a // b'; // gone"), "const s = 'a // b'; ");
  assert.equal(stripComments('const s = "/* not */"; x();'), 'const s = "/* not */"; x();');
  assert.equal(stripComments("const r = /\\/\\/x/; // gone"), "const r = /\\/\\/x/; ");
  assert.equal(stripComments("const r = /[/]/.test(s); /* c */ y();").includes("y();"), true);
  assert.equal(stripComments("const t = `a // ${ b /* c */ } // d`;"), "const t = `a // ${ b   } // d`;");
  assert.equal(stripComments("const q = 'it\\'s // here'; // gone"), "const q = 'it\\'s // here'; ");
  assert.equal(stripComments("const d = a / b; // gone\nconst e = c / d;"), "const d = a / b; \nconst e = c / d;");
});

test("block comments keep their newlines so line numbers stay stable", () => {
  assert.equal(stripComments("a\n/* x\ny\n*/b").split("\n").length, 4);
});
