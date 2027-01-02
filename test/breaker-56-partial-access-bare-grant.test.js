"use strict";

// Chrome's "on specific sites" can grant https://kfc.com/* alone. That pattern
// does not cover www.kfc.com, so the redirect rule cannot act on that address,
// yet the domain check strips "www.", asks about the bare host and reports the
// typed www address as blocked.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadBackground } = require("./helpers/background-harness.js");

test("the domain check of an ungranted www address does not say it is blocked", async () => {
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
  sandbox.chrome.permissions = {
    contains: async ({ origins }) => origins.every((origin) => origin === "https://kfc.com/*")
  };
  await vm.runInContext("queueRefreshBlockingState()", sandbox);

  const reply = await bg.message({ type: "getDiagnostics", domain: "https://www.kfc.com/menu" });

  assert.equal(reply.hostAccess, false);
  assert.equal(reply.test.blocked, false, `reported ${reply.test.reason}`);
  assert.equal(reply.test.reason, "no-host-access");
});
