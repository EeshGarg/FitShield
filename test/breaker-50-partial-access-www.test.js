"use strict";

// Chrome's "on specific sites" grants one host, commonly https://www.kfc.com/*.
// The redirect rule (||kfc.com^) then acts on www.kfc.com, but the domain check
// strips "www." before asking and reports that address as not blocked.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadBackground } = require("./helpers/background-harness.js");

test("the domain check of a granted www address says it is blocked", async () => {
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
    contains: async ({ origins }) => origins.every((origin) => origin === "https://www.kfc.com/*")
  };
  await vm.runInContext("queueRefreshBlockingState()", sandbox);

  const reply = await bg.message({ type: "getDiagnostics", domain: "https://www.kfc.com/menu" });

  assert.equal(reply.hostAccess, false);
  assert.equal(reply.test.blocked, true, `reported ${reply.test.reason}`);
});
