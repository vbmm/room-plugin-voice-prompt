// Run `room-cli plugin build` first. Loads the built dist/app.js with a mocked Cloudroom runtime and drives its window.fetch wrapper.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

const APP = process.env.APP_JS ?? new URL("./dist/app.js", import.meta.url).pathname;
const calls = [];
const rpcBodies = [];
let rpcMode = "ok";
const jobResponses = new Map();
const baseFetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url ?? String(input);
  calls.push(url);
  if (url.includes("/rpc/reframe")) {
    if (rpcMode === "fail") return new Response(JSON.stringify({ ok: false, error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } });
    const body = JSON.parse(init.body);
    rpcBodies.push(body);
    return new Response(JSON.stringify({ rewritten: `REWRITTEN: ${body.text}`, skipped: false, providerId: "p", model: "m", warmHit: false }), { headers: { "content-type": "application/json" } });
  }
  if (url.endsWith("/voice-transcription/jobs") && init?.method === "POST") {
    const nextJobId = jobResponses.get("__nextPostJobId") ?? "job_created";
    return new Response(JSON.stringify({ id: nextJobId, status: "pending" }), { headers: { "content-type": "application/json" } });
  }
  if (url.includes("/voice-transcription/jobs/")) {
    const id = url.split("/voice-transcription/jobs/")[1].split("?")[0];
    if (jobResponses.has(id)) {
      const entry = jobResponses.get(id);
      const next = Array.isArray(entry) ? entry.shift() : entry;
      return new Response(JSON.stringify(next), { headers: { "content-type": "application/json" } });
    }
  }
  if (url.includes("voice-transcription")) return new Response(JSON.stringify({ status: "completed", text: "please add a dark mode toggle to settings" }), { headers: { "content-type": "application/json" } });
  if (url.includes("/__cloud/transcribe") && !url.includes("part=")) {
    return new Response(JSON.stringify({ text: "chunked voice prompt from originating thread" }), { headers: { "content-type": "application/json" } });
  }
  return new Response("plain", { headers: { "content-type": "text/plain" } });
};

let domForms = [];
let activeElement = null;
function makeForm({ key, thread = "", voiceActive = false, transcribing = false, focusedPane = false, hasFocus = false }) {
  const form = {
    getAttribute(name) {
      if (name === "data-composer-key") return key;
      if (name === "data-composer-thread") return thread;
      if (name === "data-promptbox-voice-active") return voiceActive ? "" : null;
      return null;
    },
    hasAttribute(name) {
      if (name === "data-promptbox") return true;
      if (name === "data-composer-thread") return thread !== null;
      if (name === "data-promptbox-voice-active") return voiceActive;
      return false;
    },
    contains(el) {
      return hasFocus && el !== null && el === activeElement;
    },
    closest(sel) {
      if (sel.includes("data-promptbox")) return form;
      if (sel.includes("data-split-pane-id") && focusedPane) {
        return { getAttribute: (n) => (n === "data-focused" ? "true" : "pane_1") };
      }
      return null;
    },
    querySelector(sel) {
      if (transcribing && sel.includes("Cancel transcription")) return {};
      return null;
    },
  };
  return form;
}

globalThis.document = {
  get activeElement() {
    return activeElement;
  },
  querySelectorAll(sel) {
    if (sel.includes("data-promptbox")) return domForms;
    return [];
  },
  querySelector(sel) {
    if (sel.includes("data-promptbox-voice-active")) return domForms.find((f) => f.hasAttribute("data-promptbox-voice-active")) ?? null;
    if (sel.includes("data-promptbox")) return domForms[0] ?? null;
    return null;
  },
};
globalThis.window = globalThis;
globalThis.location = { pathname: "/" };
window.fetch = baseFetch;
window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;

let registration;
let customization;
let currentComposer = null;
const pendingEffects = [];
const activeCleanups = [];
const reactStub = {
  useEffect(fn) {
    pendingEffects.push(fn);
  },
  useRef(init) {
    return { current: init };
  },
  useSyncExternalStore(_sub, getSnap) {
    return getSnap();
  },
};
const sdkStub = {
  definePluginApp: (setup) => ({ setup, __roomPluginApp: true }),
  useComposer: () => currentComposer,
  useSettings: () => ({ values: { autoReframeVoice: true, minVoiceWords: 5 }, isLoading: false }),
};
const jsxStub = { jsx: () => null, jsxs: () => null, Fragment: "fragment" };
globalThis.__roomPluginRuntime = new Proxy(
  { react: reactStub, pluginSdkApp: sdkStub, jsxRuntime: jsxStub },
  { get: (t, k) => t[k] ?? sdkStub },
);

const mod = await import(pathToFileURL(APP).href);
mod.default.setup({
  contentScripts: { register: (r) => { registration = r; } },
  composer: { customize: (c) => { customization = c; } },
});
const ctrl = new AbortController();
const dispose = await registration.mount({ signal: ctrl.signal, pluginId: "voice-prompt", generation: 1 });

function flushEffects() {
  const cleanups = [];
  while (pendingEffects.length > 0) {
    const fn = pendingEffects.shift();
    const cleanup = fn();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
  activeCleanups.push(...cleanups);
  return cleanups;
}

function unmountAll() {
  while (activeCleanups.length > 0) activeCleanups.pop()();
  domForms = [];
  activeElement = null;
}

function makeComposer({ key, scope, text = "" }) {
  return {
    key,
    scope,
    text,
    draft: { text, mentions: [] },
    isEmpty: text.trim().length === 0,
    isSubmitting: false,
    onSubmitted: () => () => {},
  };
}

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

test("switching threads while a transcription job polls keeps the originating threadId", async () => {
  unmountAll();
  rpcBodies.length = 0;
  window.location.pathname = "/threads/thr_A";
  domForms = [makeForm({ key: "thread/thr_A", thread: "thr_A", voiceActive: true, transcribing: true })];
  jobResponses.set("__nextPostJobId", "job_switch_1");
  jobResponses.set("job_switch_1", [
    { id: "job_switch_1", status: "pending" },
    { id: "job_switch_1", status: "completed", text: "fix the authentication retry loop in thread A" },
  ]);

  await window.fetch("/api/v1/system/voice-transcription/jobs", { method: "POST" });

  // User switches to Thread B before polling finishes.
  window.location.pathname = "/threads/thr_B";
  domForms = [makeForm({ key: "thread/thr_B", thread: "thr_B", focusedPane: true })];

  await window.fetch("/api/v1/system/voice-transcription/jobs/job_switch_1");
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_switch_1");

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_A");
  unmountAll();
});

test("split pane voice-active composer wins over another pane that has draft text", async () => {
  unmountAll();
  rpcBodies.length = 0;
  const ActionBtn = customization.actions[0].component;
  const Banner = customization.banners[0].component;

  currentComposer = makeComposer({ key: "thread/thr_B", scope: { kind: "thread", threadId: "thr_B" }, text: "" });
  ActionBtn();
  Banner();
  flushEffects();

  await new Promise((r) => setTimeout(r, 10));

  // Pane A has draft text and updates later; it must not hijack voice initiated in Pane B.
  currentComposer = makeComposer({ key: "thread/thr_A", scope: { kind: "thread", threadId: "thr_A" }, text: "unfinished draft in pane A" });
  ActionBtn();
  Banner();
  flushEffects();

  window.location.pathname = "/threads/thr_B";
  domForms = [
    makeForm({ key: "thread/thr_A", thread: "thr_A", voiceActive: false }),
    makeForm({ key: "thread/thr_B", thread: "thr_B", voiceActive: true, transcribing: true }),
  ];

  jobResponses.set("job_split_1", { id: "job_split_1", status: "completed", text: "update the sidebar filter in pane B" });
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_split_1");

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_B");
  unmountAll();
});

test("chunked __cloud/transcribe keeps the originating thread across thread switches", async () => {
  unmountAll();
  rpcBodies.length = 0;
  window.location.pathname = "/threads/thr_chunk_A";
  domForms = [makeForm({ key: "thread/thr_chunk_A", thread: "thr_chunk_A", voiceActive: true, transcribing: true })];

  await window.fetch("/__cloud/transcribe?key=chk_1&part=0", { method: "POST" });

  window.location.pathname = "/threads/thr_chunk_B";
  domForms = [makeForm({ key: "thread/thr_chunk_B", thread: "thr_chunk_B", focusedPane: true })];

  await window.fetch("/__cloud/transcribe", {
    method: "POST",
    body: JSON.stringify({ action: "transcribe", key: "chk_1", parts: 1 }),
  });

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_chunk_A");
  unmountAll();
});

test("concurrent transcription jobs in two threads stay bound to their own threads", async () => {
  unmountAll();
  rpcBodies.length = 0;

  window.location.pathname = "/threads/thr_first";
  domForms = [makeForm({ key: "thread/thr_first", thread: "thr_first", voiceActive: true, transcribing: true })];
  jobResponses.set("__nextPostJobId", "job_c1");
  await window.fetch("/api/v1/system/voice-transcription/jobs", { method: "POST" });

  window.location.pathname = "/threads/thr_second";
  domForms = [makeForm({ key: "thread/thr_second", thread: "thr_second", voiceActive: true, transcribing: true })];
  jobResponses.set("__nextPostJobId", "job_c2");
  await window.fetch("/api/v1/system/voice-transcription/jobs", { method: "POST" });

  // Complete out of order: second finishes while user is in first, first finishes while user is in second.
  jobResponses.set("job_c2", { id: "job_c2", status: "completed", text: "prompt recorded inside second thread" });
  jobResponses.set("job_c1", { id: "job_c1", status: "completed", text: "prompt recorded inside first thread" });

  window.location.pathname = "/threads/thr_first";
  domForms = [makeForm({ key: "thread/thr_first", thread: "thr_first", focusedPane: true })];
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_c2");

  window.location.pathname = "/threads/thr_second";
  domForms = [makeForm({ key: "thread/thr_second", thread: "thr_second", focusedPane: true })];
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_c1");

  assert.equal(rpcBodies.length, 2);
  assert.equal(rpcBodies[0].threadId, "thr_second");
  assert.equal(rpcBodies[1].threadId, "thr_first");
  unmountAll();
});

test("clientId retry binding preserves originating thread after job failure and thread switch", async () => {
  unmountAll();
  rpcBodies.length = 0;

  window.location.pathname = "/threads/thr_retry_A";
  domForms = [makeForm({ key: "thread/thr_retry_A", thread: "thr_retry_A", voiceActive: true, transcribing: true })];
  jobResponses.set("__nextPostJobId", "job_fail_1");
  jobResponses.set("job_fail_1", { id: "job_fail_1", status: "failed", error: { message: "timeout" } });

  const firstForm = new FormData();
  firstForm.set("clientId", "42");
  await window.fetch("/api/v1/system/voice-transcription/jobs", { method: "POST", body: firstForm });
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_fail_1");

  // User switches to Thread B, then clicks Retry from toast (no composer is voice-active).
  window.location.pathname = "/threads/thr_retry_B";
  domForms = [makeForm({ key: "thread/thr_retry_B", thread: "thr_retry_B", hasFocus: true, focusedPane: true })];
  jobResponses.set("__nextPostJobId", "job_retry_2");
  jobResponses.set("job_retry_2", { id: "job_retry_2", status: "completed", text: "retried voice message from thread A" });

  const retryForm = new FormData();
  retryForm.set("clientId", "42-1797949000");
  await window.fetch("/api/v1/system/voice-transcription/jobs", { method: "POST", body: retryForm });
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_retry_2");

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_retry_A");
  unmountAll();
});

test("unbound background retry or post-reload poll never borrows the currently focused thread", async () => {
  unmountAll();
  rpcBodies.length = 0;

  window.location.pathname = "/threads/thr_other_B";
  domForms = [makeForm({ key: "thread/thr_other_B", thread: "thr_other_B", hasFocus: true, focusedPane: true })];
  jobResponses.set("job_unbound_1", { id: "job_unbound_1", status: "completed", text: "recovered voice transcript after reload" });

  await window.fetch("/api/v1/system/voice-transcription/jobs/job_unbound_1");

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, null);
  assert.equal(rpcBodies[0].projectId, null);
  unmountAll();
});

test("single-POST __cloud/transcribe captures originating thread before thread switch", async () => {
  unmountAll();
  rpcBodies.length = 0;

  window.location.pathname = "/threads/thr_single_A";
  domForms = [makeForm({ key: "thread/thr_single_A", thread: "thr_single_A", voiceActive: true, transcribing: true })];

  const singleForm = new FormData();
  singleForm.set("file", new Blob(["audio"]), "voice.webm");
  const pending = window.fetch("/__cloud/transcribe", { method: "POST", body: singleForm });

  // Switch threads immediately while single-POST is still in flight.
  window.location.pathname = "/threads/thr_single_B";
  domForms = [makeForm({ key: "thread/thr_single_B", thread: "thr_single_B", hasFocus: true, focusedPane: true })];

  await pending;

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_single_A");
  unmountAll();
});

test("unmounting a banner-only composer does not leave a zombie thread entry", async () => {
  unmountAll();
  rpcBodies.length = 0;
  const Banner = customization.banners[0].component;

  currentComposer = makeComposer({ key: "thread/thr_old", scope: { kind: "thread", threadId: "thr_old" }, text: "old draft" });
  Banner();
  const bannerCleanups = flushEffects();
  for (const fn of bannerCleanups) fn();
  activeCleanups.length = 0;

  window.location.pathname = "/threads/thr_new";
  domForms = [];
  jobResponses.set("job_zombie_1", { id: "job_zombie_1", status: "completed", text: "add keyboard shortcut for the new thread" });
  await window.fetch("/api/v1/system/voice-transcription/jobs/job_zombie_1");

  assert.equal(rpcBodies.length, 1);
  assert.equal(rpcBodies[0].threadId, "thr_new");
  unmountAll();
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
