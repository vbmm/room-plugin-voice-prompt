// Run `room-cli plugin build` first. Loads the built dist/server.js with a mocked RoomPluginApi and checks what the
// rewriting model really receives. The mock copies two behaviours of Cloudroom: an agent thread starts with the user's
// global rules on top of the plugin's prompt, and conversationOutline cuts every message at 200 characters.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

const SERVER = process.env.SERVER_JS ?? new URL("./dist/server.js", import.meta.url).pathname;
const mod = await import(pathToFileURL(SERVER).href);

const GLOBAL_RULES = "Global rules of this user: track requests in TRACKER.md for ProjectOmega, run heavy work on the build server.";

const PROJECTS = {
  proj_personal: { id: "proj_personal", kind: "personal", name: "Personal", sources: [] },
  proj_alpha: { id: "proj_alpha", kind: "standard", name: "AlphaPayments", sources: [] },
  proj_beta: { id: "proj_beta", kind: "standard", name: "BetaMusic", sources: [] },
};
const PROJECT_FILES = {
  proj_alpha: ["stripe/webhook.ts", "billing/invoice.ts"],
  proj_beta: ["audio/reverb.ts", "synth/oscillator.ts"],
};
const LONG_REPORT = `The plate reverb pass is finished. ${"Every preset was measured twice. ".repeat(20)}`;
const THREADS = {
  thr_alpha: {
    title: "Fix Stripe webhook retries",
    projectId: "proj_alpha",
    messages: [
      ["user", "Stripe webhook fails with 500 on duplicate events"],
      ["assistant", "I will add an idempotency key to stripe/webhook.ts."],
    ],
  },
  thr_beta: {
    title: "Add plate reverb filter",
    projectId: "proj_beta",
    messages: [
      ["user", "Plate reverb tail clips at high decay"],
      ["assistant", `${LONG_REPORT}Shall I free the scratch drive named Falcon?`],
    ],
  },
  thr_personal: {
    title: "Personal checklist",
    projectId: "proj_personal",
    messages: [["user", "Plan grocery and dentist errands"]],
  },
};

function createHarness({ settings = {}, complete } = {}) {
  const modelInputs = [];
  const modelsAsked = [];
  let threadSeq = 0;
  let handlers = null;
  const requireThread = (threadId) => {
    const thread = THREADS[threadId];
    if (!thread) throw new Error("HTTP 404: Thread not found");
    return { id: threadId, ...thread };
  };

  mod.default({
    log: { info() {}, warn() {} },
    onDispose() {},
    settings: {
      define: (definitions) => ({
        get: async () => ({
          ...Object.fromEntries(Object.entries(definitions).map(([key, d]) => [key, d.default])),
          ...settings,
        }),
      }),
    },
    rpc: { register: (_contract, h) => { handlers = h; } },
    experimental_aiServices: {
      complete: async ({ prompt, model, timeoutMs }) => {
        modelInputs.push(prompt);
        modelsAsked.push(model);
        return complete ? complete({ prompt, model, timeoutMs }) : { rewritten_prompt: `rewrite ${modelInputs.length}` };
      },
    },
    sdk: {
      projects: {
        list: async () => Object.values(PROJECTS),
        get: async ({ projectId }) => PROJECTS[projectId],
        files: async ({ projectId }) => ({ files: PROJECT_FILES[projectId] ?? [] }),
        fileContent: async () => ({ contentEncoding: "utf8", content: "" }),
      },
      system: {
        providerStates: async () => ({ providers: [{ providerId: "acp-antigravity", status: "ready" }] }),
        usageLimits: async () => ({}),
      },
      threads: {
        get: async ({ threadId }) => requireThread(threadId),
        conversationOutline: async ({ threadId }) => ({
          items: requireThread(threadId).messages.map(([role, text]) => ({ role, preview: text.slice(0, 200) })),
        }),
        timeline: async ({ threadId }) => ({
          rows: requireThread(threadId).messages.flatMap(([role, text]) => [
            { kind: "conversation", role, text },
            { kind: "turn" },
          ]),
        }),
        spawn: async ({ prompt }) => {
          modelInputs.push(`${GLOBAL_RULES}\n\n${prompt}`);
          return { id: `thr_helper_${++threadSeq}` };
        },
        events: { list: async () => [{ seq: 1 }], wait: async () => ({ type: "turn/started" }) },
        send: async ({ input }) => {
          modelInputs.push(`${modelInputs.at(-1)}\n\n${input[0].text}`);
          return { delivery: "sent" };
        },
        wait: async () => {},
        output: async () => ({ output: `<rewritten_prompt>rewrite ${modelInputs.length}</rewritten_prompt>` }),
        stop: async () => {},
        delete: async () => {},
      },
    },
  });
  const dictate = (text, target) => handlers.reframe({ text, source: "voice", ...target });
  return { dictate, modelInputs, modelsAsked };
}

const VAGUE = "go ahead and do it like we usually do";

test("the model receives the plugin's prompt only, never the user's global rules or another project", async () => {
  const h = createHarness();
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.equal(h.modelInputs.length, 1);
  assert.match(h.modelInputs[0], /go ahead and do it like we usually do/);
  assert.match(h.modelInputs[0], /Plate reverb tail clips/);
  assert.doesNotMatch(h.modelInputs[0], /TRACKER\.md|ProjectOmega|build server/);
});

test("a vague dictation in thread B after one in thread A carries nothing from A", async () => {
  const h = createHarness();
  await h.dictate("please debug the webhook retry backoff right now", { threadId: "thr_alpha" });
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /AlphaPayments/);
  assert.match(h.modelInputs[1], /BetaMusic/);
  assert.doesNotMatch(h.modelInputs[1], /AlphaPayments|[Ss]tripe|webhook/);
});

test("a second dictation in the same thread carries nothing from the first", async () => {
  const h = createHarness();
  await h.dictate("rename the falcon preset to osprey everywhere", { threadId: "thr_beta" });
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /osprey/);
  assert.doesNotMatch(h.modelInputs[1], /osprey/);
});

test("the question at the end of a long agent message reaches the model", async () => {
  const h = createHarness();
  await h.dictate("no I meant the other thing, the Falcon one", { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /Shall I free the scratch drive named Falcon\?/);
});

test("concurrent dictations in two threads each see their own thread only", async () => {
  const h = createHarness();
  await Promise.all([h.dictate(VAGUE, { threadId: "thr_alpha" }), h.dictate(VAGUE, { threadId: "thr_beta" })]);

  const alpha = h.modelInputs.find((input) => input.includes("AlphaPayments"));
  const beta = h.modelInputs.find((input) => input.includes("BetaMusic"));
  assert.doesNotMatch(alpha, /BetaMusic|reverb/);
  assert.doesNotMatch(beta, /AlphaPayments|[Ss]tripe/);
});

test("a thread's own project wins over the project the client sent", async () => {
  const h = createHarness();
  const personal = await h.dictate("organize my errands list by time of day", { threadId: "thr_personal", projectId: "proj_alpha" });
  const beta = await h.dictate("adjust the wet dry mix for acoustic guitars", { threadId: "thr_beta", projectId: "proj_alpha" });

  assert.equal(personal.usedProjectContext, false);
  assert.match(h.modelInputs[0], /Personal checklist/);
  assert.doesNotMatch(h.modelInputs[0], /AlphaPayments|stripe\/webhook\.ts/);
  assert.equal(beta.usedProjectContext, true);
  assert.match(h.modelInputs[1], /BetaMusic/);
  assert.doesNotMatch(h.modelInputs[1], /AlphaPayments|stripe\/webhook\.ts/);
});

test("no thread, or one that cannot be read, means no thread context", async () => {
  const h = createHarness();
  const unknown = await h.dictate(VAGUE, { threadId: null, projectId: null });
  const deleted = await h.dictate(VAGUE, { threadId: "thr_deleted", projectId: "proj_alpha" });
  const newThread = await h.dictate(VAGUE, { threadId: null, projectId: "proj_beta" });

  for (const result of [unknown, deleted]) {
    assert.equal(result.usedThreadContext, false);
    assert.equal(result.usedProjectContext, false);
  }
  assert.doesNotMatch(h.modelInputs[0] + h.modelInputs[1], /AlphaPayments|BetaMusic|Personal checklist/);
  assert.equal(newThread.usedThreadContext, false);
  assert.match(h.modelInputs[2], /BetaMusic/);
});

test("the backup model gets the same prompt when the first one fails, and a double failure rejects", async () => {
  const flaky = createHarness({
    settings: { rewriteModel: "svc/first" },
    complete: ({ model }) => {
      if (model === "svc/first") throw new Error("overloaded");
      return { rewritten_prompt: "from the backup" };
    },
  });
  const result = await flaky.dictate(VAGUE, { threadId: "thr_beta" });
  assert.equal(result.rewritten, "from the backup");
  assert.equal(flaky.modelsAsked[0], "svc/first");
  assert.equal(result.model, flaky.modelsAsked[1]);
  assert.equal(flaky.modelInputs[0], flaky.modelInputs[1]);

  const down = createHarness({ complete: () => ({ rewritten_prompt: "  " }) });
  await assert.rejects(down.dictate(VAGUE, { threadId: "thr_beta" }));
});

test("a long dictation gets 35 seconds, and the backup model only what is left of the composer's 55", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const limits = [];
  const slow = createHarness({
    complete: ({ timeoutMs }) => {
      limits.push(timeoutMs);
      t.mock.timers.tick(timeoutMs);
      throw new Error("timed out");
    },
  });
  await assert.rejects(slow.dictate(VAGUE, { threadId: "thr_beta" }));
  assert.equal(limits.length, 2);
  assert.ok(limits[0] >= 35_000);
  assert.ok(limits[0] + limits[1] < 55_000);

  // Cloudroom can queue a call before its time limit starts, and reads a limit of 0 or less as its default of 30 seconds.
  limits.length = 0;
  const queued = createHarness({
    complete: ({ timeoutMs }) => {
      limits.push(timeoutMs);
      t.mock.timers.tick(20_000 + timeoutMs);
      throw new Error("timed out");
    },
  });
  await assert.rejects(queued.dictate(VAGUE, { threadId: "thr_beta" }), /timed out/);
  assert.equal(limits.length, 1);
});

test("short voice replies and slash commands stay raw and never reach a model", async () => {
  const h = createHarness();
  for (const text of ["looks good to me", "/review the new auth module before the release"]) {
    const result = await h.dictate(text, { threadId: "thr_beta" });
    assert.equal(result.skipped, true);
    assert.equal(result.rewritten, text);
  }
  assert.equal(h.modelInputs.length, 0);
});
