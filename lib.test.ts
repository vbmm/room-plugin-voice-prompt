import assert from "node:assert/strict";
import test from "node:test";
import {
  applyReframedText,
  buildReframePrompt,
  countWords,
  draftContainsTranscript,
  extractVoiceJobId,
  extractVoiceTranscript,
  filterProjectFiles,
  formatThreadContext,
  isIgnoredProjectEntry,
  isVoiceJobCreationUrl,
  isVoiceTranscriptionUrl,
  parseRecordingId,
  parseVoiceDraft,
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

test("isIgnoredProjectEntry skips secrets, dependencies and assets", () => {
  assert.equal(isIgnoredProjectEntry(".env"), true);
  assert.equal(isIgnoredProjectEntry(".git"), true);
  assert.equal(isIgnoredProjectEntry("node_modules"), true);
  assert.equal(isIgnoredProjectEntry("logo.webp"), true);
  assert.equal(isIgnoredProjectEntry("AGENTS.md"), false);
  assert.equal(isIgnoredProjectEntry("app"), false);
});

test("extractVoiceTranscript, draftContainsTranscript, and startsWithCommand", () => {
  assert.equal(extractVoiceTranscript({ id: "j1", status: "completed", text: "fix race" }), "fix race");
  assert.equal(extractVoiceTranscript({ id: "j1", status: "pending" }), null);
  assert.equal(draftContainsTranscript("First. Hello   world", "hello world"), true);
  assert.equal(
    draftContainsTranscript("Rename it, and run the tests before finishing.", "Fix the login, and run the tests before finishing."),
    false,
  );
  assert.equal(extractVoiceTranscript({ id: "job_1" }), null);
  assert.equal(extractVoiceTranscript({ text: "  " }), null);
  assert.equal(startsWithCommand("!prompt hi", []), true);
  assert.equal(startsWithCommand("/plan:deep the migration", []), true);
  assert.equal(startsWithCommand("normal voice text", []), false);
  assert.equal(startsWithCommand("use /tmp for the cache", []), false);
  assert.equal(startsWithCommand("/ is the root path", []), false);
});

test("formatThreadContext keeps the newest messages, and both ends of a long one", () => {
  assert.equal(formatThreadContext([]), null);
  assert.equal(
    formatThreadContext([{ role: "user", text: "review\n  the plugin" }]),
    '<message from="user">\nreview the plugin\n</message>',
  );

  const report = `START ${"details ".repeat(2_000)}Which drive do I free?`;
  const long = formatThreadContext([
    ...Array.from({ length: 30 }, (_, i) => ({ role: "user" as const, text: `old ${i} ${"x".repeat(900)}` })),
    { role: "assistant", text: report },
    { role: "user", text: "wait" },
  ]);
  assert.ok(long !== null && long.length < 10_000);
  assert.match(long, /START details/);
  assert.match(long, /Which drive do I free\?/);
  assert.ok(long.endsWith('<message from="user">\nwait\n</message>'));
  assert.match(long, /old 29 /);
  assert.doesNotMatch(long, /old 0 /);
});

test("buildReframePrompt adds the author's rules, and leaves out the sections it has nothing for", () => {
  const options = {
    rawText: " make it faster ",
    source: "voice" as const,
    projectName: null,
    projectSummary: null,
    threadTitle: null,
    threadContext: null,
    extraRules: "End build tasks with: run the tests.\n\n- Keep it short.",
  };
  const bare = buildReframePrompt(options);
  assert.match(bare, /\n- End build tasks with: run the tests\.\n- Keep it short\.\n/);
  assert.match(bare, /<dictation>\nmake it faster\n<\/dictation>$/);
  assert.doesNotMatch(bare, /<project name=|<thread title=/);

  const full = buildReframePrompt({ ...options, projectName: "acme-web", threadTitle: "Perf", threadContext: "CTX" });
  assert.match(full, /<project name="acme-web">/);
  assert.match(full, /<thread title="Perf">\nCTX\n<\/thread>/);
});

test("applyReframedText keeps the draft's mentions in front of the rewrite", () => {
  const withMentions = applyReframedText(
    { text: "Fix @app.tsx now", mentions: [{ from: 4, to: 12, kind: "path" }] },
    "Optimize rendering.",
  );
  assert.equal(withMentions.text, "@app.tsx\n\nOptimize rendering.");
  assert.deepEqual(withMentions.mentions, [{ from: 0, to: 8, kind: "path" }]);
});

test("voice URLs, recording ids and recording drafts are parsed strictly", () => {
  assert.equal(isVoiceJobCreationUrl("/api/v1/system/voice-transcription/jobs"), true);
  assert.equal(isVoiceJobCreationUrl("/api/v1/system/voice-transcription/jobs?x=1"), true);
  assert.equal(isVoiceJobCreationUrl("/api/v1/system/voice-transcription/jobs/job_1"), false);
  assert.equal(extractVoiceJobId("/api/v1/system/voice-transcription/jobs/job_123"), "job_123");
  assert.equal(extractVoiceJobId("https://host.run/api/v1/system/voice-transcription/jobs/job_42?a=1"), "job_42");
  assert.equal(extractVoiceJobId("/api/v1/system/voice-transcription/jobs"), null);

  assert.equal(parseRecordingId("1797949000000"), 1797949000000);
  assert.equal(parseRecordingId("1797949000000-1797949009999"), 1797949000000);
  for (const bad of ["", "abc", "12-", "-12", null, 42]) assert.equal(parseRecordingId(bad), null);

  assert.deepEqual(parseVoiceDraft({ draftScope: { kind: "thread", projectId: "p", threadId: "thr_1" }, label: "Fix" }), {
    kind: "thread",
    threadId: "thr_1",
  });
  assert.deepEqual(parseVoiceDraft({ draftScope: { kind: "new-thread" } }), { kind: "new-thread" });
  for (const bad of [undefined, null, "x", {}, { draftScope: null }, { draftScope: { kind: "thread" } }, { draftScope: { kind: "automation-edit" } }]) {
    assert.equal(parseVoiceDraft(bad), null);
  }
});
