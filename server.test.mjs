// Run `room-cli plugin build` first. Loads the built dist/server.js with a mocked RoomPluginApi and tests reframe RPC isolation.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

const SERVER = process.env.SERVER_JS ?? new URL("./dist/server.js", import.meta.url).pathname;
const mod = await import(pathToFileURL(SERVER).href);
const voicePromptPlugin = mod.default;

function createHarness() {
  let spawnSeq = 0;
  const helperTurns = new Map();
  const spawned = [];
  const deleted = [];
  let handlers = null;
  let disposeFn = null;

  const projects = {
    proj_personal: { id: "proj_personal", kind: "personal", name: "Personal", sources: [] },
    proj_alpha: { id: "proj_alpha", kind: "standard", name: "AlphaPayments", sources: [] },
    proj_beta: { id: "proj_beta", kind: "standard", name: "BetaMusic", sources: [] },
  };
  const projectFiles = {
    proj_alpha: ["stripe/webhook.ts", "billing/invoice.ts"],
    proj_beta: ["audio/reverb.ts", "synth/oscillator.ts"],
  };
  const threads = {
    thr_alpha_1: { id: "thr_alpha_1", title: "Fix Stripe webhook retries", projectId: "proj_alpha" },
    thr_alpha_2: { id: "thr_alpha_2", title: "Export PDF invoices", projectId: "proj_alpha" },
    thr_beta_1: { id: "thr_beta_1", title: "Add plate reverb filter", projectId: "proj_beta" },
    thr_personal_1: { id: "thr_personal_1", title: "Personal checklist", projectId: "proj_personal" },
  };
  const outlines = {
    thr_alpha_1: [{ role: "user", preview: "Stripe webhook fails with 500 on duplicate events" }],
    thr_alpha_2: [{ role: "user", preview: "PDF invoice generator drops VAT line" }],
    thr_beta_1: [{ role: "user", preview: "Plate reverb tail clips at high decay" }],
    thr_personal_1: [{ role: "user", preview: "Plan grocery and dentist errands" }],
  };

  const room = {
    log: { info: () => {}, warn: () => {} },
    onDispose: (fn) => {
      disposeFn = fn;
    },
    settings: {
      define: () => ({
        get: async () => ({
          autoReframeVoice: true,
          minVoiceWords: 5,
          extraRules: "",
          routingMode: "auto",
          providerId: "acp-antigravity",
          model: "gemini-4-neon",
          reasoningLevel: "low",
        }),
      }),
    },
    rpc: {
      register: (_contract, h) => {
        handlers = h;
      },
    },
    sdk: {
      projects: {
        list: async () => Object.values(projects),
        get: async ({ projectId }) => projects[projectId] ?? null,
        files: async ({ projectId }) => ({ files: projectFiles[projectId] ?? [] }),
        fileContent: async () => ({ contentEncoding: "utf8", content: "" }),
      },
      system: {
        providerStates: async () => ({ providers: [{ providerId: "acp-antigravity", status: "ready" }] }),
        usageLimits: async () => ({}),
      },
      threads: {
        get: async ({ threadId }) => threads[threadId] ?? null,
        conversationOutline: async ({ threadId }) => ({ items: outlines[threadId] ?? [] }),
        spawn: async ({ prompt }) => {
          const id = `thr_helper_${++spawnSeq}`;
          spawned.push(id);
          helperTurns.set(id, [prompt]);
          return { id };
        },
        events: {
          list: async ({ threadId }) => [{ seq: helperTurns.get(threadId)?.length ?? 1 }],
          wait: async () => ({ type: "turn/started" }),
        },
        send: async ({ threadId, input }) => {
          helperTurns.get(threadId)?.push(input[0].text);
          return { delivery: "sent" };
        },
        wait: async () => {},
        output: async ({ threadId }) => {
          const turns = helperTurns.get(threadId) ?? [];
          const latest = turns[turns.length - 1] ?? "";
          return { output: `<rewritten_prompt>${threadId}#${turns.length}: ${latest.slice(0, 60)}</rewritten_prompt>` };
        },
        stop: async () => {},
        delete: async ({ threadId }) => {
          deleted.push(threadId);
        },
      },
    },
  };

  voicePromptPlugin(room);
  return { handlers, helperTurns, spawned, deleted, dispose: () => disposeFn?.() };
}

test("switching between two threads in different projects isolates helper sessions and context", async () => {
  const h = createHarness();
  const rAlpha = await h.handlers.reframe({
    text: "please debug the webhook retry backoff right now",
    source: "voice",
    threadId: "thr_alpha_1",
  });
  const rBeta = await h.handlers.reframe({
    text: "please tune the decay curve on the reverb",
    source: "voice",
    threadId: "thr_beta_1",
  });

  assert.equal(rAlpha.warmHit, false);
  assert.equal(rBeta.warmHit, false);
  assert.deepEqual(h.spawned, ["thr_helper_1", "thr_helper_2"]);
  assert.ok(h.deleted.includes("thr_helper_1"), "previous thread's helper must be deleted on thread switch");

  const betaHistory = h.helperTurns.get("thr_helper_2").join("\n");
  assert.match(betaHistory, /Project: BetaMusic/);
  assert.match(betaHistory, /Plate reverb tail clips/);
  assert.doesNotMatch(betaHistory, /AlphaPayments|Stripe webhook/);
  await h.dispose();
});

test("switching between two threads in the same project never reuses the other thread's helper", async () => {
  const h = createHarness();
  await h.handlers.reframe({
    text: "please debug the webhook retry backoff right now",
    source: "voice",
    threadId: "thr_alpha_1",
  });
  const rSecond = await h.handlers.reframe({
    text: "please fix the missing VAT line on exported PDFs",
    source: "voice",
    threadId: "thr_alpha_2",
  });

  assert.equal(rSecond.warmHit, false);
  assert.deepEqual(h.spawned, ["thr_helper_1", "thr_helper_2"]);
  const secondHistory = h.helperTurns.get("thr_helper_2").join("\n");
  assert.match(secondHistory, /Export PDF invoices/);
  assert.doesNotMatch(secondHistory, /Stripe webhook/);
  await h.dispose();
});

test("consecutive rewrites in the same thread reuse that thread's warm helper", async () => {
  const h = createHarness();
  const first = await h.handlers.reframe({
    text: "please debug the webhook retry backoff right now",
    source: "voice",
    threadId: "thr_alpha_1",
  });
  const second = await h.handlers.reframe({
    text: "also add idempotency tests for duplicate stripe payloads",
    source: "voice",
    threadId: "thr_alpha_1",
  });

  assert.equal(first.warmHit, false);
  assert.equal(second.warmHit, true);
  assert.deepEqual(h.spawned, ["thr_helper_1"]);
  await h.dispose();
});

test("new-thread rewrites never reuse a warm helper and delete their ephemeral helper immediately", async () => {
  const h = createHarness();
  await h.handlers.reframe({
    text: "please debug the webhook retry backoff right now",
    source: "voice",
    threadId: "thr_alpha_1",
  });
  const newOne = await h.handlers.reframe({
    text: "draft a fresh onboarding plan for a new project",
    source: "voice",
    threadId: null,
    projectId: "proj_beta",
  });
  const newTwo = await h.handlers.reframe({
    text: "summarize my personal errands for tomorrow morning",
    source: "voice",
    threadId: null,
    projectId: null,
  });

  assert.equal(newOne.warmHit, false);
  assert.equal(newTwo.warmHit, false);
  assert.deepEqual(h.spawned, ["thr_helper_1", "thr_helper_2", "thr_helper_3"]);
  assert.ok(h.deleted.includes("thr_helper_1"));
  assert.ok(h.deleted.includes("thr_helper_2"));
  assert.ok(h.deleted.includes("thr_helper_3"));
  assert.doesNotMatch(h.helperTurns.get("thr_helper_2").join("\n"), /AlphaPayments|Stripe webhook/);
  assert.doesNotMatch(h.helperTurns.get("thr_helper_3").join("\n"), /AlphaPayments|BetaMusic/);
  await h.dispose();
});

test("stale client projectId never overrides the target thread's authoritative project", async () => {
  const h = createHarness();
  const personalRes = await h.handlers.reframe({
    text: "organize my personal errands list by time of day",
    source: "voice",
    threadId: "thr_personal_1",
    projectId: "proj_alpha",
  });
  assert.equal(personalRes.usedProjectContext, false);
  const personalPrompt = h.helperTurns.get("thr_helper_1").join("\n");
  assert.doesNotMatch(personalPrompt, /AlphaPayments|stripe\/webhook\.ts/);
  assert.match(personalPrompt, /Personal checklist/);

  const betaRes = await h.handlers.reframe({
    text: "adjust the reverb wet dry mix for acoustic guitars",
    source: "voice",
    threadId: "thr_beta_1",
    projectId: "proj_alpha",
  });
  assert.equal(betaRes.usedProjectContext, true);
  const betaPrompt = h.helperTurns.get("thr_helper_2").join("\n");
  assert.match(betaPrompt, /Project: BetaMusic/);
  assert.doesNotMatch(betaPrompt, /AlphaPayments|stripe\/webhook\.ts/);
  await h.dispose();
});

test("concurrent reframe calls for two distinct threads stay strictly isolated", async () => {
  const h = createHarness();
  const [rAlpha, rBeta] = await Promise.all([
    h.handlers.reframe({
      text: "inspect stripe webhook retries and add idempotency check",
      source: "voice",
      threadId: "thr_alpha_1",
    }),
    h.handlers.reframe({
      text: "inspect plate reverb tail clipping at high decay",
      source: "voice",
      threadId: "thr_beta_1",
    }),
  ]);

  assert.equal(rAlpha.warmHit, false);
  assert.equal(rBeta.warmHit, false);
  assert.deepEqual(h.spawned, ["thr_helper_1", "thr_helper_2"]);
  assert.doesNotMatch(h.helperTurns.get("thr_helper_1").join("\n"), /BetaMusic|reverb/);
  assert.doesNotMatch(h.helperTurns.get("thr_helper_2").join("\n"), /AlphaPayments|Stripe/);
  await h.dispose();
});
