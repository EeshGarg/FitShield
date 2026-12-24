"use strict";
/**
 * Settings pass limits go through the worker: `setPassLimits` is the only write,
 * the inputs show the limits in force, and a looser limit that is waiting for
 * local midnight is announced under the controls. The page is rendered with the
 * same compact DOM as settings-blocklist.test.js (its helpers are reused, not
 * copied, by loading that file with the test registrar stubbed out).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function helpers() {
  const file = path.join(__dirname, "settings-blocklist.test.js");
  let src = fs.readFileSync(file, "utf8");
  src = src.replace("sendMessage: async () => workerResponse",
    "sendMessage: async (m) => (typeof workerResponse === 'function' ? workerResponse(m) : workerResponse)");
  const mod = { exports: {} };
  const fakeRequire = (id) => (id === "node:test" ? () => {} : require(path.join(__dirname, id.startsWith(".") ? id : "../node_modules/" + id)));
  const wrapped = vm.runInThisContext(
    `(function (require, module, exports, __dirname, __filename) { ${src}\n;module.exports = { renderSettings, waitFor }; })`,
    { filename: file }
  );
  wrapped((id) => (id === "node:test" ? () => {} : id.startsWith(".") ? require(path.join(__dirname, id)) : require(id)), mod, mod.exports, __dirname, file);
  return mod.exports;
}

const { renderSettings, waitFor } = helpers();

function worker(setReply, state = {}) {
  const sent = [];
  const fn = (m) => {
    sent.push(m);
    if (m.type === "getBlockState") return { ok: true, enabled: true, timerSeconds: 60, passDurationMinutes: 5, deliverySites: [], fastFoodSites: [], customSites: [], ...state };
    if (m.type === "setPassLimits") return typeof setReply === "function" ? setReply(m) : setReply;
    return undefined;
  };
  fn.sent = sent;
  return fn;
}

const change = async (doc, id, value) => {
  const input = doc.getById(id);
  input.value = value;
  await Promise.all((input._listeners.change || []).map((fn) => fn({})));
};

test("settings: a looser limit is sent to the worker, shown as the effective value, and the pending note appears", async () => {
  const store = { uiLanguage: "en" };
  const effectiveAt = new Date(2030, 0, 2, 0, 0, 0).getTime();
  const w = worker(() => ({ ok: true, effective: { passDailyLimit: 2, passCooldownMinutes: 10 }, pending: { passDailyLimit: 0, passCooldownMinutes: 10, effectiveAt } }), { passDailyLimit: 2, passCooldownMinutes: 10 });
  const doc = renderSettings(store, w);
  assert.ok(await waitFor(() => doc.getById("passDailyLimit").value === "2"));
  assert.equal(doc.getById("passLimitPendingNote").hidden, true);

  await change(doc, "passDailyLimit", "0");
  assert.ok(await waitFor(() => w.sent.some((m) => m.type === "setPassLimits")));
  const msg = w.sent.find((m) => m.type === "setPassLimits");
  assert.deepEqual({ ...msg }, { type: "setPassLimits", passDailyLimit: 0 }, "only the changed field, as a number");
  assert.ok(await waitFor(() => doc.getById("passLimitPendingNote").hidden === false));
  assert.equal(doc.getById("passDailyLimit").value, "2", "the input shows the limit in force, not the typed one");
  assert.match(doc.getById("passLimitPendingNote").textContent, /^Your looser limit takes effect at .+\.$|passLimitPending/);
  assert.equal("passDailyLimit" in store, false, "settings must not write the limit straight to storage");
  assert.equal("passCooldownMinutes" in store, false);
});

test("settings: a stricter limit applies at once and no pending note is shown", async () => {
  const store = { uiLanguage: "en" };
  const w = worker(() => ({ ok: true, effective: { passDailyLimit: 3, passCooldownMinutes: 30 }, pending: null }));
  const doc = renderSettings(store, w);
  assert.ok(await waitFor(() => w.sent.some((m) => m.type === "getBlockState")));
  await change(doc, "passCooldownMinutes", "30");
  await change(doc, "passDailyLimit", "3");
  assert.ok(await waitFor(() => doc.getById("passDailyLimit").value === "3"));
  assert.equal(doc.getById("passCooldownMinutes").value, "30");
  assert.equal(doc.getById("passLimitPendingNote").hidden, true);
  assert.equal("passDailyLimit" in store, false);
});

test("settings: the pending note is rendered on load from getBlockState", async () => {
  const effectiveAt = new Date(2030, 0, 2, 0, 0, 0).getTime();
  const w = worker(null, { passDailyLimit: 1, passCooldownMinutes: 0, passLimitPending: { passDailyLimit: 5, passCooldownMinutes: 0, effectiveAt } });
  const doc = renderSettings({ uiLanguage: "en" }, w);
  assert.ok(await waitFor(() => doc.getById("passLimitPendingNote").hidden === false));
  assert.equal(doc.getById("passDailyLimit").value, "1");
});

test("settings: the permanent loosening note is present and described by the inputs", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "extension", "settings.html"), "utf8");
  assert.match(html, /id="passLimitLoosenNote"[^>]*data-i18n="passLimitLoosenNote"/);
  assert.match(html, /id="passDailyLimit"[^>]*aria-describedby="[^"]*passLimitLoosenNote/);
});
