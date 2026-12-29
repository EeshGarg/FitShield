"use strict";

// Chrome's "on specific sites" leaves <all_urls> ungranted while rules still act
// on the granted hosts. The domain check must answer for the tested host.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadBackground } = require("./helpers/background-harness.js");

async function workerGranting(...granted) {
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
  const asked = [];
  // Chrome answers by pattern coverage, not by string equality: <all_urls>
  // covers every web pattern, and *://*/* covers every http(s) pattern.
  const covers = (held, wanted) =>
    held === wanted || held === "<all_urls>" ||
    (held === "*://*/*" && /^(\*|https?):\/\//.test(wanted));
  sandbox.chrome.permissions = {
    contains: async ({ origins }) => {
      asked.push(...origins);
      return origins.every((wanted) => granted.some((held) => covers(held, wanted)));
    }
  };
  await vm.runInContext("queueRefreshBlockingState()", sandbox);
  return { asked, diagnose: (domain) => bg.message({ type: "getDiagnostics", domain }) };
}

test("a granted site gets its real blocked answer under partial access", async () => {
  const { diagnose } = await workerGranting("https://doordash.com/*");
  const reply = await diagnose("doordash.com");

  assert.equal(reply.hostAccess, false);
  assert.equal(reply.test.blocked, true);
  assert.equal(reply.test.reason, "brand");
});

test("an ungranted site gets no-host-access, asked about the normalized host only", async () => {
  const { asked, diagnose } = await workerGranting("https://doordash.com/*");
  const reply = await diagnose("HTTPS://KFC.com/menu?x=*://*/*");

  assert.equal(reply.test.blocked, false);
  assert.equal(reply.test.reason, "no-host-access");
  assert.ok(asked.includes("https://kfc.com/*"), asked.join());
});

test("the last decision does not call partial access off", async () => {
  const { diagnose } = await workerGranting("https://doordash.com/*");
  const reply = await diagnose("doordash.com");

  assert.equal(reply.lastDecision, "limited — site access is not granted for all websites");
});

test("full access reports the refresh decision and never asks per host", async () => {
  const { asked, diagnose } = await workerGranting("*://*/*");
  const reply = await diagnose("doordash.com");

  assert.match(reply.lastDecision, /^active /);
  assert.equal(reply.test.blocked, true);
  assert.deepEqual([...new Set(asked)], ["*://*/*"]);
});

test("a default install, granted <all_urls>, still reports full access", async () => {
  const { asked, diagnose } = await workerGranting("<all_urls>");
  const reply = await diagnose("doordash.com");

  assert.equal(reply.hostAccess, true);
  assert.match(reply.lastDecision, /^active /);
  assert.equal(reply.test.blocked, true);
  assert.deepEqual([...new Set(asked)], ["*://*/*"]);
});
