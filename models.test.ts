import assert from "node:assert/strict";
import test from "node:test";
import { findModel, modelOptions, rankModels, type ServiceModels } from "./models.ts";

const models = (...names: [string, string][]) => names.map(([model, displayName]) => ({ model, displayName }));

// What Cloudroom v217 lists, in its own order.
const CATALOG: ServiceModels[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    models: models(
      ["claude-opus-5-5[1m]", "Opus 5.5 (1M)"],
      ["claude-fable-5-2", "Fable 5.2"],
      ["claude-fable-5-1", "Fable 5.1"],
      ["claude-sonnet-5", "Sonnet 5"],
      ["claude-opus-5-5", "Opus 5.5"],
      ["claude-sonnet-5-5", "Sonnet 5.5"],
      ["claude-haiku-5-5", "Haiku 5.5"],
      ["claude-haiku-4-5-20251001", "Haiku 4.5"],
      ["claude-opus-5", "Opus 5"],
      ["claude-opus-4-8", "Opus 4.8"],
      ["claude-opus-5-6", "Opus 5.6"],
      ["claude-sonnet-5-6", "Sonnet 5.6"],
      ["claude-sonnet-5-6[1m]", "Sonnet 5.6 (1M)"],
    ),
  },
  {
    id: "acp-antigravity",
    displayName: "Antigravity",
    models: models(
      ["gemini-4-neon", "Gemini Neon"],
      ["gemini-4-carbon", "Gemini Carbon"],
      ["gemini-helium", "Gemini Helium"],
      ["gemini-4-hydrogen", "Gemini Hydrogen"],
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
      ["claude-opus-5-5", "Claude Opus 5.5"],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ),
  },
];
const labels = (services: ServiceModels[]) => rankModels(services).map((option) => option.label);

test("light models come first, then the bigger ones, and the newest version of a model before its older ones", () => {
  assert.deepEqual(labels(CATALOG), [
    "Haiku 5.5 · Claude Code",
    "Gemini Helium · Antigravity",
    "Gemini Hydrogen · Antigravity",
    "Haiku 4.5 · Claude Code",
    "Sonnet 5.6 · Claude Code",
    "Gemini Neon · Antigravity",
    "Claude Sonnet 5.5 · Antigravity",
    "Sonnet 5.5 · Claude Code",
    "Sonnet 5 · Claude Code",
    "Opus 5.6 · Claude Code",
    "Gemini Carbon · Antigravity",
    "Claude Opus 5.5 · Antigravity",
    "Opus 5.5 · Claude Code",
    "Opus 5 · Claude Code",
    "Opus 4.8 · Claude Code",
    "Fable 5.2 · Claude Code",
    "Fable 5.1 · Claude Code",
  ]);
});

test("the order does not depend on the order Cloudroom lists a service's models in", () => {
  const claude = { ...CATALOG[0], models: [...CATALOG[0].models].reverse() };
  assert.deepEqual(labels([claude]), labels([CATALOG[0]]));
});

test("a model of an unknown family sits between the light and the big ones", () => {
  const service = {
    id: "codex",
    displayName: "Codex",
    models: models(["gpt-9-quasar", "GPT-9 Quasar"], ["gpt-6.3-astra", "GPT-6.3 Astra"], ["gpt-6-luna", "GPT-6 Luna"], ["gemini-9", "Gemini 9"], ["gpt-9-mini", "GPT-9 Mini"]),
  };
  assert.deepEqual(labels([service]), ["GPT-6 Luna · Codex", "GPT-9 Mini · Codex", "GPT-9 Quasar · Codex", "Gemini 9 · Codex", "GPT-6.3 Astra · Codex"]);
});

test("the menu keeps a model that is no longer listed, and always has the default", () => {
  const ranked = rankModels([CATALOG[1]]);
  const options = modelOptions([CATALOG[1]], "claude-code/claude-haiku-3");
  assert.deepEqual(options.slice(0, ranked.length), ranked);
  assert.deepEqual(options.slice(ranked.length), [
    { value: "claude-code/claude-haiku-3", label: "claude-code/claude-haiku-3 (not listed now)" },
    { value: "claude-code/claude-opus-5-5", label: "claude-code/claude-opus-5-5 (not listed now)" },
  ]);
  assert.deepEqual(modelOptions(CATALOG, null), rankModels(CATALOG));
});

test("a name typed by hand finds its model, unless it fits none or several", () => {
  const options = rankModels(CATALOG);
  const found = (name: string) => findModel(name, options);
  assert.equal(found("claude-code/claude-opus-5-5"), "claude-code/claude-opus-5-5");
  assert.equal(found("Helium"), "acp-antigravity/gemini-helium");
  assert.equal(found("gemini helium"), "acp-antigravity/gemini-helium");
  assert.equal(found("claude-haiku-5-5"), "claude-code/claude-haiku-5-5");
  assert.equal(found("Haiku 5.5"), "claude-code/claude-haiku-5-5");
  assert.equal(found("Haiku 4.5"), "claude-code/claude-haiku-4-5-20251001");
  assert.equal(found("haiku"), null);
  assert.equal(found("Haiku 5"), null, "Haiku 5 is not Haiku 5.5");
  assert.equal(found("claude-code/claude-haiku-5"), null);
  assert.equal(found("opus 5.5"), null);
  assert.equal(found("grok"), null);
  assert.equal(found("  "), null);

  const gemini = [{ id: "g", displayName: "G", models: models(["gemini-9", "Gemini 9"], ["gemini-helium", "Gemini Helium"]) }];
  assert.equal(findModel("gemini", rankModels(gemini)), null, "a bare family name fits both");
});
