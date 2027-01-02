"use strict";

// getBlockState reports hostAccessNone: true only when no web page at all is
// granted, so the popup can stop describing blocking or passes. Null when the
// browser cannot be asked.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadBackground } = require("./helpers/background-harness.js");

async function hostAccessNoneWith(permissions) {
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
  sandbox.chrome.permissions = { contains: async () => false, ...permissions };
  await vm.runInContext("queueRefreshBlockingState()", sandbox);

  const reply = await bg.message({ type: "getBlockState" });
  assert.equal(reply.ok, true);
  return reply.hostAccessNone;
}

const granting = (...origins) => ({ getAll: async () => ({ origins }) });

test("no web origin granted is reported as none", async () => {
  assert.equal(await hostAccessNoneWith(granting()), true);
  assert.equal(await hostAccessNoneWith(granting("file://*/*")), true);
});

test("any web grant, broad or a single site, is not none", async () => {
  for (const origin of ["<all_urls>", "*://*/*", "https://kfc.com/*"]) {
    assert.equal(await hostAccessNoneWith(granting(origin)), false, origin);
  }
});

test("a browser that cannot be asked reports unknown", async () => {
  assert.equal(await hostAccessNoneWith({}), null);
  assert.equal(await hostAccessNoneWith({ getAll: async () => { throw new Error("unavailable"); } }), null);
});
