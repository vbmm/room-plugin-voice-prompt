// Run `room-cli plugin build` first. Loads the built dist/app.js with a mocked Cloudroom runtime and drives its window.fetch wrapper.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

const APP = process.env.APP_JS ?? new URL("./dist/app.js", import.meta.url).pathname;
const calls = [];
let rpcMode = "ok";
const baseFetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url ?? String(input);
  calls.push(url);
  if (url.includes("/rpc/reframe")) {
    if (rpcMode === "fail") return new Response(JSON.stringify({ ok: false, error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ rewritten: `REWRITTEN: ${body.text}`, skipped: false, providerId: "p", model: "m", warmHit: false }), { headers: { "content-type": "application/json" } });
  }
  if (url.includes("voice-transcription")) return new Response(JSON.stringify({ status: "completed", text: "please add a dark mode toggle to settings" }), { headers: { "content-type": "application/json" } });
  return new Response("plain", { headers: { "content-type": "text/plain" } });
};
globalThis.window = globalThis;
globalThis.location = { pathname: "/" };
window.fetch = baseFetch;
window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;

let registration;
const stub = new Proxy({}, { get: (_, k) => (k === "definePluginApp" ? (setup) => ({ setup, __roomPluginApp: true }) : () => null) });
const reactStub = new Proxy({}, { get: () => () => null });
globalThis.__roomPluginRuntime = new Proxy({ react: reactStub, pluginSdkApp: stub }, { get: (t, k) => t[k] ?? stub });

const mod = await import(pathToFileURL(APP).href);
mod.default.setup({
  contentScripts: { register: (r) => { registration = r; } },
  composer: { customize: () => {} },
});
const ctrl = new AbortController();
const dispose = await registration.mount({ signal: ctrl.signal, pluginId: "voice-prompt", generation: 1 });

test("non-voice requests pass through untouched, with no RPC", async () => {
  calls.length = 0;
  const res = await window.fetch("/api/v1/threads/thr_1/messages");
  assert.equal(await res.text(), "plain");
  assert.deepEqual(calls, ["/api/v1/threads/thr_1/messages"]);
});

test("a completed voice transcription is rewritten through the plugin RPC", async () => {
  calls.length = 0;
  const res = await window.fetch("/api/v1/system/voice-transcription/jobs/job_1");
  const body = await res.json();
  assert.equal(body.text, "REWRITTEN: please add a dark mode toggle to settings");
  assert.equal(body.status, "completed");
  assert.deepEqual(calls, ["/api/v1/system/voice-transcription/jobs/job_1", "/api/v1/plugins/voice-prompt/rpc/reframe"]);
});

test("a failed RPC returns the raw transcript", async () => {
  rpcMode = "fail";
  const res = await window.fetch("/api/v1/system/voice-transcription/jobs/job_2");
  assert.equal((await res.json()).text, "please add a dark mode toggle to settings");
  rpcMode = "ok";
});

test("chunk uploads (?part=) are not rewritten", async () => {
  calls.length = 0;
  await window.fetch("/__cloud/transcribe?key=k&part=0");
  assert.deepEqual(calls, ["/__cloud/transcribe?key=k&part=0"]);
});

test("after unmount, a wrapper that could not be unhooked only passes requests on", async () => {
  const outer = window.fetch;            // simulate another script wrapping fetch on top of ours
  window.fetch = (i, n) => outer(i, n);
  ctrl.abort();
  dispose?.();
  calls.length = 0;
  const res = await window.fetch("/api/v1/system/voice-transcription/jobs/job_3");
  assert.equal((await res.json()).text, "please add a dark mode toggle to settings");
  assert.deepEqual(calls, ["/api/v1/system/voice-transcription/jobs/job_3"]);
});
