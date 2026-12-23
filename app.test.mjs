// Run `room-cli plugin build` first. Loads the built dist/app.js with a mocked Cloudroom runtime and drives its
// window.fetch wrapper. The mocked recording store has the layout of Cloudroom's `cloudroom-voice` IndexedDB database:
// audio chunks under [recordingId, n] and the draft the recording belongs to under [recordingId, -1].
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { pathToFileURL } from "node:url";

const APP = process.env.APP_JS ?? new URL("./dist/app.js", import.meta.url).pathname;
const JOBS = "/api/v1/system/voice-transcription/jobs";
const RAW = "please add a dark mode toggle to settings";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const calls = [];
const rpcBodies = [];
let rpcFails = false;
let nextJobId = "job_1";
let jobStatus = { status: "completed", text: RAW };

const baseFetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url ?? String(input);
  calls.push(url);
  if (url.includes("/rpc/reframe")) {
    if (rpcFails) return json({ ok: false, error: { message: "boom" } }, 500);
    const body = JSON.parse(init.body);
    rpcBodies.push(body);
    return json({ rewritten: `REWRITTEN: ${body.text}`, skipped: false, model: "m" });
  }
  if (url.endsWith("/jobs") && init?.method === "POST") return json({ id: nextJobId, status: "pending" });
  if (url.includes("voice-transcription")) return json(jobStatus);
  if (url === "/__cloud/transcribe") return json({ text: RAW });
  return new Response("plain", { headers: { "content-type": "text/plain" } });
};

// `null` means Cloudroom has not created the database, "stuck" that it never answers.
let recordings = new Map();
let storeCreated = false;
const settle = (request, result) => queueMicrotask(() => { request.result = result; request.onsuccess?.(); });
globalThis.indexedDB = {
  open(name) {
    assert.equal(name, "cloudroom-voice");
    const request = {};
    if (recordings === "stuck") return request;
    if (recordings === null) {
      let aborted = false;
      request.transaction = { abort: () => { aborted = true; } };
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        if (aborted) { request.error = new Error("AbortError"); request.onerror?.(); return; }
        storeCreated = true;
        settle(request, { transaction() { throw new Error("NotFoundError: no such object store"); }, close() {} });
      });
      return request;
    }
    const entries = recordings;
    settle(request, {
      close() {},
      transaction: () => ({
        objectStore: () => ({
          get(key) { const r = {}; settle(r, entries.get(JSON.stringify(key))); return r; },
          getAllKeys() { const r = {}; settle(r, [...entries.keys()].map((key) => JSON.parse(key))); return r; },
        }),
      }),
    });
    return request;
  },
};
function record(id, draftScope) {
  recordings.set(JSON.stringify([id, 0]), "audio");
  if (draftScope) recordings.set(JSON.stringify([id, -1]), { draftScope });
}
const threadDraft = (threadId) => ({ kind: "thread", projectId: "proj_x", threadId });

// What the user is looking at: a focused, voice-active composer of `threadId`, as Cloudroom renders it.
let visibleThread = null;
function look(threadId) {
  visibleThread = threadId;
  window.location.pathname = `/threads/${threadId}`;
}
const visibleComposer = () => ({
  getAttribute: (name) => ({ "data-composer-key": `thread/${visibleThread}`, "data-composer-thread": visibleThread })[name] ?? null,
  hasAttribute: () => true,
  contains: () => true,
  closest: () => null,
  querySelector: () => null,
});
globalThis.document = {
  activeElement: null,
  querySelectorAll: () => (visibleThread ? [visibleComposer()] : []),
  querySelector: () => (visibleThread ? visibleComposer() : null),
};
globalThis.window = globalThis;
globalThis.location = { pathname: "/" };
window.fetch = baseFetch;

let registration;
let customization;
let currentComposer = null;
const effects = [];
const cleanups = [];
const reactStub = {
  useEffect: (fn) => effects.push(fn),
  useRef: (init) => ({ current: init }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
};
const sdkStub = {
  definePluginApp: (setup) => ({ setup, __roomPluginApp: true }),
  useComposer: () => currentComposer,
  useSettings: () => ({ values: { autoReframeVoice: true, minVoiceWords: 5 }, isLoading: false }),
};
globalThis.__roomPluginRuntime = new Proxy(
  { react: reactStub, pluginSdkApp: sdkStub, jsxRuntime: { jsx: () => null, jsxs: () => null, Fragment: "fragment" } },
  { get: (t, k) => t[k] ?? sdkStub },
);

const mod = await import(pathToFileURL(APP).href);
mod.default.setup({
  contentScripts: { register: (r) => { registration = r; } },
  composer: { customize: (c) => { customization = c; } },
});
let controller = new AbortController();
let dispose = await registration.mount({ signal: controller.signal, pluginId: "voice-prompt", generation: 1 });

// Has only what the running Cloudroom provides: the SDK types also list onSubmitted, which it does not have.
function mountComposer(key, scope, text = "") {
  currentComposer = {
    key, scope, text, draft: { text, mentions: [] }, isEmpty: !text, isSubmitting: false,
    setInputLock() {}, setTextEffect() {}, replace() {}, focus() {},
  };
  customization.banners[0].component();
  while (effects.length > 0) {
    const cleanup = effects.shift()();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
  return currentComposer;
}

function startJob(jobId, clientId) {
  nextJobId = jobId;
  const body = new FormData();
  if (clientId) body.set("clientId", clientId);
  return window.fetch(JOBS, { method: "POST", body });
}
const poll = async (jobId) => (await window.fetch(`${JOBS}/${jobId}`)).json();

beforeEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
  calls.length = 0;
  rpcBodies.length = 0;
  rpcFails = false;
  recordings = new Map();
  storeCreated = false;
  visibleThread = null;
  window.location.pathname = "/";
  jobStatus = { status: "completed", text: RAW };
});

test("non-voice requests pass through untouched, with no RPC", async () => {
  const res = await window.fetch("/api/v1/threads/thr_1/messages");
  assert.equal(await res.text(), "plain");
  assert.deepEqual(calls, ["/api/v1/threads/thr_1/messages"]);
});

test("a completed transcription is rewritten, and a failed rewrite returns the raw transcript", async () => {
  const body = await poll("job_ok");
  assert.equal(body.text, `REWRITTEN: ${RAW}`);
  assert.equal(body.status, "completed");

  rpcFails = true;
  assert.equal((await poll("job_ko")).text, RAW);
});

test("chunk uploads (?part=) are not rewritten", async () => {
  await window.fetch("/__cloud/transcribe?key=k&part=0", { method: "POST" });
  assert.deepEqual(calls, ["/__cloud/transcribe?key=k&part=0"]);
});

test("leaving thread A while recording keeps A, even when B's composer is recording by then", async () => {
  record(1000, threadDraft("thr_A"));
  look("thr_B");
  await startJob("job_left", "1000");
  await poll("job_left");
  assert.equal(rpcBodies[0].threadId, "thr_A");
});

test("concurrent recordings keep their own threads when they finish out of order", async () => {
  record(1001, threadDraft("thr_A"));
  look("thr_A");
  await startJob("job_A", "1001");
  record(1002, threadDraft("thr_B"));
  look("thr_B");
  await startJob("job_B", "1002");

  await poll("job_B");
  await poll("job_A");
  assert.deepEqual(rpcBodies.map((body) => body.threadId), ["thr_B", "thr_A"]);
});

test("a retry after a page reload still goes to the recording's thread", async () => {
  record(1003, threadDraft("thr_A"));
  look("thr_B");
  await startJob("job_retry", "1003-1797949000000");
  await poll("job_retry");
  assert.equal(rpcBodies[0].threadId, "thr_A");
});

test("a request without a recording id uses the only recording there is", async () => {
  record(1001, threadDraft("thr_A"));
  look("thr_B");
  await window.fetch("/__cloud/transcribe", { method: "POST", body: JSON.stringify({ action: "transcribe", key: "k", parts: 1 }) });
  await poll("job_started_before_a_plugin_reload");
  assert.deepEqual(rpcBodies.map((body) => body.threadId), ["thr_A", "thr_A"]);
});

test("when the recording's thread is not known, no thread is guessed", async () => {
  look("thr_B");
  const cases = {
    "several recordings and no id": () => { record(1001, threadDraft("thr_A")); record(1002, threadDraft("thr_B")); },
    "no recording left": () => {},
    "a recording saved without its draft": () => record(1001, null),
    "a draft that is not a thread": () => record(1001, { kind: "automation-edit", automationId: "auto_1" }),
    "a draft Cloudroom changed the shape of": () => record(1001, { kind: "thread", id: "thr_A" }),
    "no recording database": () => { recordings = null; },
    "a recording database that never answers": () => { recordings = "stuck"; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    recordings = new Map();
    rpcBodies.length = 0;
    arrange();
    await window.fetch("/__cloud/transcribe", { method: "POST" });
    assert.equal(rpcBodies[0].threadId, null, name);
    assert.equal(rpcBodies[0].projectId, null, name);
  }
  assert.equal(storeCreated, false, "creating Cloudroom's database would leave it without its object store");
});

test("a dictation for a new thread uses that composer's project, and no thread", async () => {
  mountComposer("thread/thr_B", { kind: "thread", threadId: "thr_B" });
  mountComposer("new", { kind: "new-thread", projectId: "proj_picked" });
  record(1004, { kind: "new-thread" });
  look("thr_B");
  await startJob("job_new", "1004");
  await poll("job_new");
  assert.equal(rpcBodies[0].threadId, null);
  assert.equal(rpcBodies[0].projectId, "proj_picked");
});

test("typed prompts use their composer's own scope, and never the thread in the address bar", async () => {
  look("thr_B");
  const rewrite = (scope) =>
    customization.plusMenu[0].run({ composer: mountComposer("typed", scope, "tidy up the settings page please") });
  await rewrite({ kind: "thread", threadId: "thr_A" });
  await rewrite({ kind: "some-future-kind" });
  assert.deepEqual(rpcBodies.map((body) => body.threadId), ["thr_A", null]);
});

test("after unmount, a wrapper that could not be unhooked only passes requests on", async () => {
  const outer = window.fetch; // another script wrapped fetch on top of ours
  window.fetch = (input, init) => outer(input, init);
  controller.abort();
  dispose?.();
  assert.equal((await poll("job_3")).text, RAW);
  assert.deepEqual(calls, [`${JOBS}/job_3`]);
});
