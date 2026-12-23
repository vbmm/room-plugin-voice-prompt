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
let rpcHangs = false;
let nextJobId = "job_1";
let jobStatus = { status: "completed", text: RAW };

const baseFetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url ?? String(input);
  calls.push(url);
  if (url.includes("/rpc/reframe")) {
    if (rpcFails) return json({ ok: false, error: { message: "boom" } }, 500);
    if (rpcHangs) {
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    }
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

// The live transcription service, as Cloudroom's live-voice.ts uses it: audio goes in, and asking to commit settles the
// text of what was said.
const LIVE_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&token=t";
globalThis.WebSocket = class {
  received = [];
  constructor(url) { this.url = url; }
  send(data) {
    this.received.push(data);
    if (JSON.parse(data).commit) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ message_type: "committed_transcript", text: RAW }) }));
  }
  close() { queueMicrotask(() => this.onclose?.()); }
};
const audio = (commit) => JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: "AAAA", commit });

// How Cloudroom ends a dictation shown live. Resolves with the text it delivers with no further request, or null when
// it transcribes the recording instead.
function endLiveDictation(socket) {
  return new Promise((resolve) => {
    socket.onclose = () => resolve(null);
    socket.onmessage = ({ data }) => resolve(JSON.parse(data).text);
    socket.send(audio(true));
  });
}

let registration;
let customization;
let currentComposer = null;
let autoReframeVoice = true;
const effects = [];
const cleanups = [];
const reactStub = {
  useEffect: (fn) => effects.push(fn),
  useRef: (init) => ({ current: init }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
};
const element = (type, props) => ({ type, props });
const sdkStub = {
  definePluginApp: (setup) => ({ setup, __roomPluginApp: true }),
  useComposer: () => currentComposer,
  useSettings: () => ({ values: { autoReframeVoice, minVoiceWords: 5 }, isLoading: false }),
};
globalThis.__roomPluginRuntime = new Proxy(
  { react: reactStub, pluginSdkApp: sdkStub, jsxRuntime: { jsx: element, jsxs: element, Fragment: "fragment" } },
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

// What the banner says once its effects have run. Empty when it shows nothing.
function bannerText(key, scope, text) {
  mountComposer(key, scope, text);
  const read = (node) =>
    typeof node === "string" ? node : Array.isArray(node) ? node.map(read).join("") : node ? read(node.props.children) : "";
  const banner = read(customization.banners[0].component());
  effects.length = 0;
  return banner;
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
  rpcHangs = false;
  autoReframeVoice = true;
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

test("a dictation shown live is transcribed from its recording at the end, so its text can be rewritten", async () => {
  const socket = new WebSocket(LIVE_URL);
  socket.send(audio(false));
  assert.deepEqual(socket.received, [audio(false)], "the words still show live while the author talks");
  assert.equal(await endLiveDictation(socket), null);
});

test("with automatic rewriting off, a dictation shown live keeps its live text", async () => {
  autoReframeVoice = false;
  mountComposer("live-off", { kind: "thread", threadId: "thr_A" });
  assert.equal(await endLiveDictation(new WebSocket(LIVE_URL)), RAW);
  autoReframeVoice = true;
  mountComposer("live-on", { kind: "thread", threadId: "thr_A" });
  assert.equal(await endLiveDictation(new WebSocket(LIVE_URL)), null);
});

test("other sockets are left alone, whatever they send", async () => {
  const socket = new WebSocket("wss://cloudroom.example/api/v1/ws");
  assert.equal(await endLiveDictation(socket), RAW);
  assert.deepEqual(socket.received, [audio(true)]);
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

test("when the recording's thread is not known, no thread is guessed", async () => {
  look("thr_B");
  const cases = {
    "no id, and one recording kept from another thread": () => record(1001, threadDraft("thr_A")),
    "no id, and several recordings": () => { record(1001, threadDraft("thr_A")); record(1002, threadDraft("thr_B")); },
    "an id that is not in the store": () => { record(1001, threadDraft("thr_A")); return "2002"; },
    "a recording saved without its draft": () => { record(1001, null); return "1001"; },
    "a draft that is not a thread": () => { record(1001, { kind: "automation-edit", automationId: "auto_1" }); return "1001"; },
    "a draft Cloudroom changed the shape of": () => { record(1001, { kind: "thread", id: "thr_A" }); return "1001"; },
    "no recording database": () => { recordings = null; return "1001"; },
    "a recording database that never answers": () => { recordings = "stuck"; return "1001"; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    recordings = new Map();
    rpcBodies.length = 0;
    await startJob("job_unknown", arrange());
    await poll("job_unknown");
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

test("a rewrite made for thread A offers its Undo in A only, whatever thread B's draft looks like", async () => {
  const inA = { kind: "thread", threadId: "thr_A" };
  const inB = { kind: "thread", threadId: "thr_B" };
  const dictated = "fix the login redirect, and run the tests before finishing";
  jobStatus = { status: "completed", text: dictated };
  record(1005, threadDraft("thr_A"));
  await startJob("job_undo_A", "1005");
  const rewritten = (await poll("job_undo_A")).text;
  record(1006, threadDraft("thr_C"));
  await startJob("job_undo_C", "1006");
  await poll("job_undo_C");

  assert.equal(bannerText("undo-B", inB, "rename the settings page, and run the tests before finishing"), "");
  assert.equal(bannerText("undo-B", inB, rewritten), "");
  assert.match(bannerText("undo-A", inA, rewritten), /Undo to raw/);
});

test("deleting a recording while it is rewritten stops the rewrite, with no error to show", { timeout: 2_000 }, async () => {
  const scope = { kind: "thread", threadId: "thr_A" };
  mountComposer("deleted", scope);
  record(1007, threadDraft("thr_A"));
  await startJob("job_deleted", "1007");
  rpcHangs = true;
  const recording = new AbortController();
  const answer = window.fetch(`${JOBS}/job_deleted`, { signal: recording.signal });
  while (!calls.some((url) => url.includes("/rpc/reframe"))) await new Promise(setImmediate);
  assert.match(bannerText("deleted", scope, ""), /Reframing/);

  recording.abort();
  assert.equal((await (await answer).json()).text, RAW);
  assert.equal(bannerText("deleted", scope, ""), "");
});

test("a typed prompt whose rewrite never answers is given back to the author", { timeout: 2_000 }, async (t) => {
  const timeLimit = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeLimit.signal);
  rpcHangs = true;
  const scope = { kind: "thread", threadId: "thr_A" };
  const composer = mountComposer("stuck", scope, "tidy up the settings page please");
  const locks = [];
  composer.setInputLock = (locked) => locks.push(locked);
  const run = customization.plusMenu[0].run({ composer });
  timeLimit.abort(new DOMException("signal timed out", "TimeoutError"));
  await run;
  assert.deepEqual(locks, [true, false]);
  assert.match(bannerText("stuck", scope, composer.text), /raw prompt kept/);
});

test("after unmount, a wrapper that could not be unhooked only passes requests on", async () => {
  // Another script wrapped both on top of ours.
  const outerFetch = window.fetch;
  window.fetch = (input, init) => outerFetch(input, init);
  const outerSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) { outerSend.call(this, data); };
  controller.abort();
  dispose?.();
  assert.equal((await poll("job_3")).text, RAW);
  assert.deepEqual(calls, [`${JOBS}/job_3`]);
  assert.equal(await endLiveDictation(new WebSocket(LIVE_URL)), RAW);
});
