import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  FALLBACK_MODEL,
  FALLBACK_PROVIDER,
  applyReframedText,
  buildReframePrompt,
  countWords,
  draftContainsTranscript,
  extractRewrittenPrompt,
  extractVoiceTranscript,
  filterProjectFiles,
  formatThreadContext,
  isIgnoredProjectEntry,
  isTransientHelperError,
  isVoiceTranscriptionUrl,
  maxApplicableUsagePercent,
  selectHelperCandidates,
  shouldAutoReframeVoice,
  startsWithCommand,
} from "./lib.ts";

test("isVoiceTranscriptionUrl matches sync, job polling, and __cloud/transcribe, but skips ?part= chunks", () => {
  assert.equal(isVoiceTranscriptionUrl("/api/v1/system/voice-transcription"), true);
  assert.equal(
    isVoiceTranscriptionUrl("https://example.cloudroom.run/api/v1/system/voice-transcription/jobs/job_123"),
    true,
  );
  assert.equal(isVoiceTranscriptionUrl("/__cloud/transcribe"), true);
  assert.equal(isVoiceTranscriptionUrl("https://example.cloudroom.run/__cloud/transcribe?key=abc&part=0"), false);
  assert.equal(isVoiceTranscriptionUrl("/api/v1/threads/thr_1/messages"), false);
  assert.equal(isVoiceTranscriptionUrl("/api/v1/system/voice-transcription-other"), false);
});

test("countWords and shouldAutoReframeVoice skip short voice confirmations and explicit commands", () => {
  assert.equal(countWords("yes"), 1);
  assert.equal(countWords("  looks good to me "), 4);
  assert.equal(shouldAutoReframeVoice("yes", 5), false);
  assert.equal(shouldAutoReframeVoice("looks good do it", 5), false);
  assert.equal(shouldAutoReframeVoice("refactor the settings page dark mode", 5), true);
  assert.equal(shouldAutoReframeVoice("yes", 0), true);
  assert.equal(shouldAutoReframeVoice("/review the new auth module before the release", 5), false);
  assert.equal(shouldAutoReframeVoice("!deploy the staging build after the tests pass", 5), false);
  assert.equal(shouldAutoReframeVoice("refactor the settings page dark mode", 5, [{ from: 0, to: 4, kind: "command" }]), false);
});

test("filterProjectFiles removes binary/font/image/lock assets and caps count", () => {
  const input = [
    { path: "app/page.tsx" },
    { path: "app/apple-icon.png" },
    { path: "app/fonts/inter-latin.woff2" },
    { path: "app/fonts/inter-ofl.txt" },
    { path: "brand/logo.webp" },
    { path: "brand/mark.svg" },
    { path: "package-lock.json" },
    { path: "LICENSE" },
    { path: "src/server.ts" },
    { path: "next.config.ts" },
  ];
  assert.deepEqual(filterProjectFiles(input, 20), ["app/page.tsx", "src/server.ts", "next.config.ts"]);
  assert.deepEqual(filterProjectFiles(input, 2), ["app/page.tsx", "src/server.ts"]);
  assert.deepEqual(
    filterProjectFiles([".env", ".env.local", ".git/config", "node_modules/pkg/index.js", "src/index.ts"], 20),
    ["src/index.ts"],
  );
});

test("isIgnoredProjectEntry and isTransientHelperError", () => {
  assert.equal(isIgnoredProjectEntry(".env"), true);
  assert.equal(isIgnoredProjectEntry(".git"), true);
  assert.equal(isIgnoredProjectEntry("node_modules"), true);
  assert.equal(isIgnoredProjectEntry("logo.webp"), true);
  assert.equal(isIgnoredProjectEntry("AGENTS.md"), false);
  assert.equal(isIgnoredProjectEntry("app"), false);

  assert.equal(
    isTransientHelperError(
      new Error("ThreadWaitUnreachableError: Thread thr_abc is in status error and will not reach idle"),
    ),
    true,
  );
  assert.equal(isTransientHelperError(new Error("Host is not connected")), true);
  assert.equal(isTransientHelperError(new Error("Reframe cancelled.")), false);
  assert.equal(isTransientHelperError(new Error("Unknown model gpt-x")), false);
});

test("maxApplicableUsagePercent ignores Antigravity Weekly 3P window for Gemini", () => {
  const agy = {
    status: "ok",
    windows: [
      { label: "Five-hour limit", usedPercent: 23 },
      { label: "Weekly limit", usedPercent: 52 },
      { label: "Weekly · 3P", usedPercent: 100 },
    ],
  };
  assert.equal(maxApplicableUsagePercent("acp-antigravity", agy), 52);
  assert.equal(maxApplicableUsagePercent("claude-code", { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100 }] }), 100);
  assert.equal(maxApplicableUsagePercent("claude-code", { status: "unauthenticated" }), 100);
});

test("selectHelperCandidates skips 100%-exhausted providers and switches when Gemini >= 80%", () => {
  // Gemini healthy (52%), Claude exhausted (100%) -> only Gemini returned
  const onlyGem = selectHelperCandidates(
    {
      "acp-antigravity": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 52 }, { label: "Weekly · 3P", usedPercent: 100 }] },
      "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100 }] },
    },
    { routingMode: "auto", providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "low" },
  );
  assert.deepEqual(onlyGem, [{ providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "low" }]);

  // Gemini >= 80% (85%), Claude healthy (40%) -> Haiku first, Gemini fallback
  const preferHaiku = selectHelperCandidates(
    {
      "acp-antigravity": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 85 }] },
      "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 40 }] },
    },
    { routingMode: "auto", providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "low" },
  );
  assert.deepEqual(preferHaiku.map((c) => c.providerId), [FALLBACK_PROVIDER, DEFAULT_PROVIDER]);
  assert.equal(preferHaiku[0].model, FALLBACK_MODEL);

  // Both healthy (<80%) -> Neon first, Haiku fallback
  const bothOk = selectHelperCandidates(
    {
      "acp-antigravity": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 30 }] },
      "claude-code": { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 30 }] },
    },
    { routingMode: "auto", providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "low" },
  );
  assert.deepEqual(bothOk.map((c) => c.providerId), [DEFAULT_PROVIDER, FALLBACK_PROVIDER]);
});

test("extractVoiceTranscript, draftContainsTranscript, and startsWithCommand", () => {
  assert.equal(extractVoiceTranscript({ id: "j1", status: "completed", text: "fix race" }), "fix race");
  assert.equal(extractVoiceTranscript({ id: "j1", status: "pending" }), null);
  assert.equal(draftContainsTranscript("Hello   world", "hello world"), true);
  assert.equal(extractVoiceTranscript({ id: "job_1" }), null);
  assert.equal(extractVoiceTranscript({ text: "  " }), null);
  assert.equal(startsWithCommand("!prompt hi", []), true);
  assert.equal(startsWithCommand("/plan:deep the migration", []), true);
  assert.equal(startsWithCommand("normal voice text", []), false);
  assert.equal(startsWithCommand("use /tmp for the cache", []), false);
  assert.equal(startsWithCommand("/ is the root path", []), false);
});

test("formatThreadContext, buildReframePrompt, extractRewrittenPrompt, and applyReframedText", () => {
  const ctx = formatThreadContext([{ role: "user", preview: "review plugin" }]);
  assert.equal(ctx, "- user: review plugin");

  const prompt = buildReframePrompt({
    rawText: "make it faster",
    source: "voice",
    projectName: "acme-web",
    projectSummary: "Top workspace files: app/page.tsx",
    threadTitle: "Perf",
    threadContext: ctx,
    extraRules: "End build tasks with: run the tests.\n\n- Keep it short.",
  });
  assert.match(prompt, /completely independent prompt-rewrite request/);
  assert.match(prompt, /Project: acme-web/);
  assert.match(prompt, /\n- End build tasks with: run the tests\.\n- Keep it short\.\n/);
  assert.doesNotMatch(buildReframePrompt({ rawText: "x", source: "text" }), /^Project:|^Recent messages in this thread:/m);

  assert.equal(extractRewrittenPrompt("<rewritten_prompt>Done.</rewritten_prompt>"), "Done.");
  assert.equal(extractRewrittenPrompt("```draft\nDone 2.\n```"), "Done 2.");

  const withMentions = applyReframedText(
    { text: "Fix @app.tsx now", mentions: [{ from: 4, to: 12, kind: "path" }] },
    "Optimize rendering.",
  );
  assert.equal(withMentions.text, "@app.tsx\n\nOptimize rendering.");
  assert.deepEqual(withMentions.mentions, [{ from: 0, to: 8, kind: "path" }]);
});

test("selectHelperCandidates only tries signed-in providers", () => {
  const opts = { routingMode: "auto" as const, providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "low" };
  assert.deepEqual(
    selectHelperCandidates(null, { ...opts, availableProviders: new Set([FALLBACK_PROVIDER, "codex"]) }).map((c) => c.providerId),
    [FALLBACK_PROVIDER],
  );
  assert.deepEqual(selectHelperCandidates(null, { ...opts, availableProviders: new Set(["codex"]) }), []);
  assert.deepEqual(
    selectHelperCandidates(null, { ...opts, availableProviders: null }).map((c) => c.providerId),
    [DEFAULT_PROVIDER, FALLBACK_PROVIDER],
  );

  // Fixed mode keeps the provider the user named, even one Cloudroom did not list.
  const fixed = selectHelperCandidates(null, {
    routingMode: "fixed",
    providerId: "codex",
    model: "gpt-6-luna",
    reasoningLevel: "low",
    availableProviders: new Set(["codex", FALLBACK_PROVIDER]),
  });
  assert.deepEqual(fixed.map((c) => `${c.providerId}/${c.model}`), ["codex/gpt-6-luna", `${FALLBACK_PROVIDER}/${FALLBACK_MODEL}`]);
});

test("auto mode skips providers at their limit or signed out, and Haiku follows the reasoning setting", () => {
  const full = { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 100 }] };
  const opts = { routingMode: "auto" as const, providerId: DEFAULT_PROVIDER, model: DEFAULT_MODEL, reasoningLevel: "medium" };
  assert.deepEqual(selectHelperCandidates({ [DEFAULT_PROVIDER]: full, [FALLBACK_PROVIDER]: full }, opts), []);
  assert.deepEqual(
    selectHelperCandidates({ [DEFAULT_PROVIDER]: { status: "unauthenticated" } }, opts).map((c) => `${c.providerId}/${c.reasoningLevel}`),
    [`${FALLBACK_PROVIDER}/medium`],
  );
});

test("extractRewrittenPrompt keeps a code block that sits inside an untagged prompt", () => {
  const reply = "Fix the parser.\n\n```ts\nparse(x)\n```\n\nThen run the tests.";
  assert.equal(extractRewrittenPrompt(reply), reply);
  assert.equal(extractRewrittenPrompt("```markdown\nWhole reply.\n```"), "Whole reply.");
});
