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

const HAIKU = "claude-code/claude-haiku-5-5";
const HELIUM = "acp-antigravity/gemini-helium";
const DEFAULT = "claude-code/claude-opus-5-5";
const CATALOG = {
  "claude-code": [["claude-opus-5-5", "Opus 5.5"], ["claude-haiku-5-5", "Haiku 5.5"]],
  "acp-antigravity": [["gemini-helium", "Gemini Helium"]],
  codex: new Error("Codex CLI not found"),
};

// Loads the plugin like Cloudroom does. `settings` are the stored values and `kv` the plugin's storage: both outlive a
// reload. Like Cloudroom, it refuses to define a setting twice, reads a stored value a select does not list as the
// select's default, and refuses to store one.
async function createHarness({ settings = {}, complete, catalog = {}, kv = new Map() } = {}) {
  const modelInputs = [];
  const modelsAsked = [];
  const stored = { ...settings };
  let threadSeq = 0;
  let handlers = null;
  let descriptors = {};
  let services = [];
  let unload = new AbortController();
  let reloads = 0;
  const requireThread = (threadId) => {
    const thread = THREADS[threadId];
    if (!thread) throw new Error("HTTP 404: Thread not found");
    return { id: threadId, ...thread };
  };

  const readSettings = () =>
    Object.fromEntries(
      Object.entries(descriptors).map(([key, d]) => {
        const value = stored[key] ?? d.default;
        return [key, d.type === "select" && !d.options.includes(value) ? d.default : value];
      }),
    );
  const load = async () => {
    unload.abort();
    unload = new AbortController();
    descriptors = {};
    services = [];
    await mod.default(api);
    for (const service of services) void service.start(unload.signal);
  };
  const api = {
    pluginId: "voice-prompt",
    log: { info() {}, warn() {} },
    onDispose() {},
    storage: {
      kv: {
        get: async (key) => (kv.has(key) ? JSON.parse(kv.get(key)) : undefined),
        set: async (key, value) => void kv.set(key, JSON.stringify(value)),
      },
    },
    background: { service: (_name, service) => services.push(service) },
    settings: {
      define: (added) => {
        for (const [key, d] of Object.entries(added)) {
          if (key in descriptors) throw new Error(`setting "${key}" is already defined`);
          if (d.type === "select" && !d.options.includes(d.default)) throw new Error("default must be one of its options");
          descriptors[key] = d;
        }
        return { get: async () => readSettings(), experimental_set: async (values) => {
            const d = descriptors.rewriteModel;
            if (d.type === "select" && !d.options.includes(values.rewriteModel)) throw new Error("must be one of its options");
            Object.assign(stored, values);
          },
        };
      },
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
      plugins: {
        reload: async (args) => {
          // Without an id, Cloudroom reloads every plugin.
          assert.deepEqual(args, { pluginId: "voice-prompt" });
          reloads += 1;
          if (reloads > 5) throw new Error("the plugin keeps reloading itself");
          await load();
        },
      },
      providers: {
        models: async ({ providerId }) => {
          const models = await catalog[providerId];
          if (models instanceof Error) throw models;
          return { models: models.map(([model, displayName]) => ({ model, displayName })) };
        },
      },
      system: {
        config: async () => ({
          aiServices: {
            services: [
              ...Object.keys(catalog).map((id) => ({ id, displayName: id, kinds: ["inference"] })),
              { id: "ears", displayName: "Ears", kinds: ["voice"] },
            ],
          },
        }),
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
  };
  await load();
  const dictate = (text, target) => handlers.reframe({ text, source: "voice", ...target });
  return {
    dictate,
    modelInputs,
    modelsAsked,
    kv,
    load,
    reloads: () => reloads,
    field: () => descriptors.rewriteModel,
    selected: () => readSettings().rewriteModel,
    pick: (value) => void (stored.rewriteModel = value),
    close: () => unload.abort(),
  };
}
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
};

const VAGUE = "go ahead and do it like we usually do";

test("the model receives the plugin's prompt only, never the user's global rules or another project", async () => {
  const h = await createHarness();
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.equal(h.modelInputs.length, 1);
  assert.match(h.modelInputs[0], /go ahead and do it like we usually do/);
  assert.match(h.modelInputs[0], /Plate reverb tail clips/);
  assert.doesNotMatch(h.modelInputs[0], /TRACKER\.md|ProjectOmega|build server/);
});

test("a vague dictation in thread B after one in thread A carries nothing from A", async () => {
  const h = await createHarness();
  await h.dictate("please debug the webhook retry backoff right now", { threadId: "thr_alpha" });
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /AlphaPayments/);
  assert.match(h.modelInputs[1], /BetaMusic/);
  assert.doesNotMatch(h.modelInputs[1], /AlphaPayments|[Ss]tripe|webhook/);
});

test("a second dictation in the same thread carries nothing from the first", async () => {
  const h = await createHarness();
  await h.dictate("rename the falcon preset to osprey everywhere", { threadId: "thr_beta" });
  await h.dictate(VAGUE, { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /osprey/);
  assert.doesNotMatch(h.modelInputs[1], /osprey/);
});

test("the question at the end of a long agent message reaches the model", async () => {
  const h = await createHarness();
  await h.dictate("no I meant the other thing, the Falcon one", { threadId: "thr_beta" });

  assert.match(h.modelInputs[0], /Shall I free the scratch drive named Falcon\?/);
});

test("concurrent dictations in two threads each see their own thread only", async () => {
  const h = await createHarness();
  await Promise.all([h.dictate(VAGUE, { threadId: "thr_alpha" }), h.dictate(VAGUE, { threadId: "thr_beta" })]);

  const alpha = h.modelInputs.find((input) => input.includes("AlphaPayments"));
  const beta = h.modelInputs.find((input) => input.includes("BetaMusic"));
  assert.doesNotMatch(alpha, /BetaMusic|reverb/);
  assert.doesNotMatch(beta, /AlphaPayments|[Ss]tripe/);
});

test("a thread's own project wins over the project the client sent", async () => {
  const h = await createHarness();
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
  const h = await createHarness();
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
  const flaky = await createHarness({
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

  const down = await createHarness({ complete: () => ({ rewritten_prompt: "  " }) });
  await assert.rejects(down.dictate(VAGUE, { threadId: "thr_beta" }));
});

test("a long dictation gets 35 seconds, and the backup model only what is left of the composer's 55", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const limits = [];
  const slow = await createHarness({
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
  const queued = await createHarness({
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
  const h = await createHarness();
  for (const text of ["looks good to me", "/review the new auth module before the release"]) {
    const result = await h.dictate(text, { threadId: "thr_beta" });
    assert.equal(result.skipped, true);
    assert.equal(result.rewritten, text);
  }
  assert.equal(h.modelInputs.length, 0);
});

test("the model setting becomes a menu of what Cloudroom lists, light models first, and the picked one rewrites", async () => {
  const h = await createHarness({ catalog: CATALOG });
  assert.equal(h.field().type, "string", "nothing is known yet");
  await settle();

  assert.equal(h.field().type, "select");
  assert.deepEqual(h.field().options, [HAIKU, HELIUM, DEFAULT]);
  assert.equal(h.field().experimental_optionLabels[HAIKU], "Haiku 5.5 · claude-code · light");
  assert.equal(h.selected(), DEFAULT);
  assert.equal(h.reloads(), 1);

  h.pick(HELIUM);
  const result = await h.dictate(VAGUE, { threadId: "thr_beta" });
  assert.equal(result.model, HELIUM);
  assert.deepEqual(h.modelsAsked, [HELIUM]);
  h.close();
});

test("an unchanged list does not reload the plugin again", async () => {
  const h = await createHarness({ catalog: CATALOG });
  await settle();
  h.pick(HAIKU);
  await h.load();
  await settle();
  assert.equal(h.reloads(), 1);
  assert.equal(h.selected(), HAIKU);
  h.close();
});

test("a model name typed in an earlier version is moved to its menu entry", async () => {
  const h = await createHarness({ catalog: CATALOG, settings: { rewriteModel: "Gemini Helium" } });
  await settle();
  assert.equal(h.selected(), HELIUM);
  await h.dictate(VAGUE, { threadId: "thr_beta" });
  assert.deepEqual(h.modelsAsked, [HELIUM]);
  h.close();
});

test("a saved model that is not listed, or no longer, stays selected and stays in use", async () => {
  const typed = await createHarness({ catalog: CATALOG, settings: { rewriteModel: "svc/private-model" } });
  await settle();
  assert.equal(typed.selected(), "svc/private-model");
  assert.equal(typed.field().options.at(-1), "svc/private-model");
  await typed.dictate(VAGUE, { threadId: "thr_beta" });
  assert.deepEqual(typed.modelsAsked, ["svc/private-model"]);
  typed.close();

  const catalog = { ...CATALOG };
  const h = await createHarness({ catalog });
  await settle();
  h.pick(HELIUM);
  delete catalog["acp-antigravity"];
  await h.load();
  await settle();
  assert.equal(h.selected(), HELIUM);
  assert.match(h.field().experimental_optionLabels[HELIUM], /not listed now/);
  h.pick(HAIKU);
  await h.load();
  await settle();
  assert.deepEqual(h.field().options, [HAIKU, DEFAULT]);
  h.close();
});

test("a service that fails to list its models keeps the ones it had", async () => {
  const catalog = { ...CATALOG };
  const h = await createHarness({ catalog });
  await settle();
  catalog["acp-antigravity"] = new Error("not signed in");
  await h.load();
  await settle();
  assert.deepEqual(h.field().options, [HAIKU, HELIUM, DEFAULT]);
  assert.equal(h.reloads(), 1);
  h.close();
});

test("with no list at all, the model stays a text field and rewrites still work", async () => {
  for (const catalog of [{}, { codex: new Error("down") }, { "claude-code": [] }]) {
    const h = await createHarness({ catalog, settings: { rewriteModel: HAIKU } });
    await settle();
    assert.equal(h.field().type, "string");
    assert.equal(h.reloads(), 0);
    await h.dictate(VAGUE, { threadId: "thr_beta" });
    assert.deepEqual(h.modelsAsked, [HAIKU]);
    h.close();
  }
});

test("a stored list the plugin cannot read is ignored, and replaced", async () => {
  const h = await createHarness({ catalog: CATALOG, kv: new Map([["model-list", JSON.stringify({ services: "?" })]]) });
  assert.equal(h.field().type, "string");
  await settle();
  assert.equal(h.field().type, "select");
  h.close();
});

test("an emptied model setting means the default, and does not reload the plugin over and over", async () => {
  const h = await createHarness({ catalog: CATALOG, settings: { rewriteModel: " " } });
  await settle();
  assert.equal(h.reloads(), 1);
  assert.deepEqual(h.field().options, [HAIKU, HELIUM, DEFAULT]);
  assert.equal(h.selected(), DEFAULT);
  h.close();
});

test("a model without a name in Cloudroom's list is left out", async () => {
  const h = await createHarness({ catalog: { "claude-code": [["", "?"], ...CATALOG["claude-code"]] } });
  await settle();
  assert.equal(h.reloads(), 1);
  assert.deepEqual(h.field().options, [HAIKU, DEFAULT]);
  h.close();
});

test("a typed name finds its model even when that model's service answers only later", async () => {
  const catalog = { ...CATALOG, "acp-antigravity": new Error("not started") };
  const h = await createHarness({ catalog, settings: { rewriteModel: "Helium" } });
  await settle();
  assert.equal(h.selected(), "Helium");
  catalog["acp-antigravity"] = CATALOG["acp-antigravity"];
  await h.load();
  await settle();
  assert.equal(h.selected(), HELIUM);
  assert.deepEqual(h.field().options, [HAIKU, HELIUM, DEFAULT]);
  h.close();
});

test("a rewrite in progress is never cut by a new list", async () => {
  let answerList;
  let answerRewrite;
  const h = await createHarness({
    catalog: { "claude-code": new Promise((resolve) => (answerList = resolve)) },
    complete: () => new Promise((resolve) => (answerRewrite = resolve)),
  });
  const rewrite = h.dictate(VAGUE, { threadId: "thr_beta" });
  await settle();
  answerList(CATALOG["claude-code"]);
  await settle();
  assert.equal(h.reloads(), 0);
  answerRewrite({ rewritten_prompt: "done" });
  assert.equal((await rewrite).rewritten, "done");
  await h.load();
  await settle();
  assert.equal(h.field().type, "select");
  h.close();
});

test("changes the menu does not show do not reload the plugin", async () => {
  const catalog = { ...CATALOG };
  const h = await createHarness({ catalog });
  await settle();
  catalog["claude-code"] = [["claude-opus-5-5[1m]", "Opus 5.5 (1M)"], ...CATALOG["claude-code"]];
  await h.load();
  await settle();
  assert.equal(h.reloads(), 1);
  h.close();
});

test("a list that arrives after the plugin was unloaded is dropped", async () => {
  let answerList;
  const h = await createHarness({ catalog: { "claude-code": new Promise((resolve) => (answerList = resolve)) } });
  await settle();
  h.close();
  answerList(CATALOG["claude-code"]);
  await settle();
  assert.equal(h.reloads(), 0);
  assert.equal(h.kv.size, 0);
});

test("an older model that was selected before the update stays selected, until another one is picked", async () => {
  const OLD_HAIKU = "claude-code/claude-haiku-4-5";
  const catalog = { "claude-code": [...CATALOG["claude-code"], ["claude-haiku-4-5", "Haiku 4.5"]] };
  const h = await createHarness({ catalog, settings: { rewriteModel: OLD_HAIKU } });
  await settle();
  assert.equal(h.selected(), OLD_HAIKU);
  assert.equal(h.field().experimental_optionLabels[OLD_HAIKU], "Haiku 4.5 · claude-code · light");
  h.pick(HAIKU);
  await h.load();
  await settle();
  assert.deepEqual(h.field().options, [HAIKU, DEFAULT]);
  h.close();
});

test("a typed name for an older model is moved too, even when its service answers only later", async () => {
  const claude = [...CATALOG["claude-code"], ["claude-haiku-4-5", "Haiku 4.5"]];
  const catalog = { ...CATALOG, "claude-code": new Error("not started") };
  const h = await createHarness({ catalog, settings: { rewriteModel: "Haiku 4.5" } });
  await settle();
  assert.equal(h.selected(), "Haiku 4.5");
  catalog["claude-code"] = claude;
  await h.load();
  await settle();
  assert.equal(h.selected(), "claude-code/claude-haiku-4-5");
  assert.ok(!h.field().options.includes("Haiku 4.5"));
  h.close();
});
