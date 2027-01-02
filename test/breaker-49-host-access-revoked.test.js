"use strict";

// Redirect rules act only where the extension has host access. Firefox lets the
// user switch "Access your data for all websites" off, and Chrome offers "Site
// access: on click". The rules stay installed and do nothing, and the worker
// reports exactly what it reports when blocking works. permissions.contains
// needs no extra permission.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadBackground } = require("./helpers/background-harness.js");

async function snapshot(hasAccess) {
  const realCreateContext = vm.createContext;
  let sandbox;
  vm.createContext = (value, ...rest) => {
    sandbox = value;
    return realCreateContext.call(vm, value, ...rest);
  };
  let bg;
  try {
    bg = loadBackground({});
  } finally {
    vm.createContext = realCreateContext;
  }
  // Both the callback and the promise form.
  const answer = (value) => (query, cb) => (cb ? cb(value) : Promise.resolve(value));
  sandbox.chrome.permissions = {
    contains: answer(hasAccess),
    getAll: (cb) => {
      const all = { origins: hasAccess ? ["<all_urls>"] : [], permissions: [] };
      return cb ? cb(all) : Promise.resolve(all);
    },
    onAdded: { addListener() {} },
    onRemoved: { addListener() {} }
  };
  await vm.runInContext("queueRefreshBlockingState()", sandbox);
  const diagnostics = await bg.message({ type: "getDiagnostics", domain: "doordash.com" });
  const state = await bg.message({ type: "getBlockState" });
  assert.equal(diagnostics.ok, true);
  return JSON.stringify({ diagnostics, state });
}

test("losing host access changes what the worker reports", async () => {
  const granted = await snapshot(true);
  const revoked = await snapshot(false);

  assert.ok(revoked !== granted,
    "with no host access nothing is blocked, yet diagnostics and block state are unchanged");
});
