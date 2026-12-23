export const VOICE_FRESHNESS_MS = 15_000;
export const DEFAULT_MODEL = "claude-code/claude-opus-5-5";
export const BACKUP_MODEL = "claude-code/claude-haiku-5-5";
export const DEFAULT_REASONING = "low" as const;
export const DEFAULT_MIN_VOICE_WORDS = 5;
export const PROJECT_CACHE_TTL_MS = 60_000;

export interface MentionSpan {
  from: number;
  to: number;
  kind: string;
  name?: string;
}

export interface DraftLike<M extends MentionSpan = MentionSpan> {
  text: string;
  mentions: readonly M[];
}

export interface ThreadMessage {
  role: "user" | "assistant";
  text: string;
}

// The draft a voice recording belongs to.
export type VoiceDraft = { kind: "thread"; threadId: string } | { kind: "new-thread" };

export function isVoiceTranscriptionUrl(url: string): boolean {
  if (/[?&]part=/i.test(url)) return false;
  return (
    /\/api\/v1\/system\/voice-transcription(?:\/|\?|$)/.test(url) ||
    /\/__cloud\/transcribe(?:\?|$)/.test(url)
  );
}

export function isLiveVoiceUrl(url: string): boolean {
  return /^wss:\/\/api\.elevenlabs\.io\/v1\/speech-to-text\/realtime(?:\?|$)/.test(url);
}

// Cloudroom asks for a commit once, when the author ends the dictation.
export function endsLiveVoice(message: unknown): boolean {
  if (typeof message !== "string") return false;
  try {
    const body: unknown = JSON.parse(message);
    return typeof body === "object" && body !== null && "commit" in body && body.commit === true;
  } catch {
    return false;
  }
}

export function isVoiceJobCreationUrl(url: string): boolean {
  return /\/api\/v1\/system\/voice-transcription\/jobs\/?(?:\?|$)/.test(url);
}

export function extractVoiceJobId(url: string): string | null {
  const match = url.match(/\/api\/v1\/system\/voice-transcription\/jobs\/([^/?#]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

// Cloudroom sends "<recordingId>" with a recording, and "<recordingId>-<time>" when it transcribes one again.
export function parseRecordingId(clientId: unknown): number | null {
  const match = typeof clientId === "string" ? clientId.match(/^(\d+)(?:-\d+)?$/) : null;
  return match ? Number(match[1]) : null;
}

export function parseVoiceDraft(recordingMeta: unknown): VoiceDraft | null {
  if (typeof recordingMeta !== "object" || recordingMeta === null || !("draftScope" in recordingMeta)) return null;
  const scope = recordingMeta.draftScope;
  if (typeof scope !== "object" || scope === null || !("kind" in scope)) return null;
  if (scope.kind === "new-thread") return { kind: "new-thread" };
  if (scope.kind === "thread" && "threadId" in scope && typeof scope.threadId === "string" && scope.threadId) {
    return { kind: "thread", threadId: scope.threadId };
  }
  return null;
}

export function extractVoiceTranscript(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if ("status" in record && record.status !== "completed") return null;
  if (typeof record.text !== "string") return null;
  const trimmed = record.text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

export function shouldAutoReframeVoice(
  text: string,
  minWords = DEFAULT_MIN_VOICE_WORDS,
  mentions: readonly MentionSpan[] = [],
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (startsWithCommand(trimmed, mentions)) return false;
  if (minWords > 0 && countWords(trimmed) < minWords) return false;
  return true;
}

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, " ").trim().toLowerCase();
}

export function draftContainsTranscript(draftText: string, transcript: string): boolean {
  const normTranscript = normalizeWhitespace(transcript);
  return normTranscript !== "" && normalizeWhitespace(draftText).includes(normTranscript);
}

// A message that opens with a slash or bang command is addressed to that command, so it stays verbatim.
export function startsWithCommand(text: string, mentions: readonly MentionSpan[]): boolean {
  if (/^[/!][a-z][\w:.-]*(\s|$)/i.test(text.trimStart())) return true;
  return mentions.some((m) => m.kind === "command");
}

const IGNORED_ASSET_RE =
  /\.(png|jpe?g|webp|gif|svg|ico|bmp|avif|woff2?|ttf|otf|eot|pdf|mp3|wav|ogg|mp4|mov|webm|zip|tar|gz|dmg|lock)$/i;
const IGNORED_NAME_RE =
  /(^|\/)(\.env(\..*)?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*-ofl\.txt|license(\..*)?)$/i;

export const IGNORED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".next",
  ".venv",
  "venv",
  "dist",
  "build",
  "__pycache__",
  ".pytest_cache",
  ".cache",
  "coverage",
  ".turbo",
  "target",
  "Pods",
  "DerivedData",
]);

export function isIgnoredProjectEntry(name: string): boolean {
  if (!name || name.startsWith(".")) return true;
  if (IGNORED_DIR_NAMES.has(name)) return true;
  return IGNORED_ASSET_RE.test(name) || IGNORED_NAME_RE.test(name);
}

export function filterProjectFiles(files: readonly (string | { path?: string })[], maxCount = 20): string[] {
  const out: string[] = [];
  for (const entry of files) {
    const path = typeof entry === "string" ? entry : entry?.path ?? "";
    if (!path) continue;
    const segments = path.split("/");
    if (segments.some((seg) => seg.startsWith(".") || IGNORED_DIR_NAMES.has(seg))) continue;
    if (IGNORED_ASSET_RE.test(path) || IGNORED_NAME_RE.test(path)) continue;
    out.push(path);
    if (out.length >= maxCount) break;
  }
  return out;
}

function clip(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const half = Math.floor(maxChars / 2);
  return `${clean.slice(0, half).trimEnd()} […] ${clean.slice(-half).trimStart()}`;
}

const THREAD_CONTEXT_MAX_CHARS = 8_000;
const LATEST_MESSAGE_MAX_CHARS = 3_000;
const OLDER_MESSAGE_MAX_CHARS = 1_000;

// Fills the budget from the newest message back. Long messages keep their start and their end, because an agent's
// question to the user usually comes last.
export function formatThreadContext(messages: readonly ThreadMessage[]): string | null {
  const blocks: string[] = [];
  let used = 0;
  for (const message of [...messages].reverse()) {
    const text = clip(message.text, blocks.length < 2 ? LATEST_MESSAGE_MAX_CHARS : OLDER_MESSAGE_MAX_CHARS);
    if (!text) continue;
    if (used + text.length > THREAD_CONTEXT_MAX_CHARS) break;
    blocks.unshift(`<message from="${message.role}">\n${text}\n</message>`);
    used += text.length;
  }
  return blocks.length > 0 ? blocks.join("\n") : null;
}

export function buildReframePrompt(options: {
  rawText: string;
  source: "voice" | "text";
  projectName: string | null;
  projectSummary: string | null;
  threadTitle: string | null;
  threadContext: string | null;
  extraRules: string;
}): string {
  const { rawText, source, projectName, projectSummary, threadTitle, threadContext } = options;
  const extraRules = options.extraRules
    .split("\n")
    .map((line) => line.trim().replace(/^-\s*/, ""))
    .filter(Boolean)
    .map((line) => `- ${line}`);

  const sections: string[] = [];
  if (projectName) sections.push(`<project name=${JSON.stringify(projectName)}>\n${projectSummary ?? ""}\n</project>`);
  if (threadTitle || threadContext) {
    sections.push(`<thread title=${JSON.stringify(threadTitle ?? "")}>\n${threadContext ?? ""}\n</thread>`);
  }
  sections.push(`<${source === "voice" ? "dictation" : "draft"}>\n${rawText.trim()}\n</${source === "voice" ? "dictation" : "draft"}>`);

  return [
    `Rewrite the author's ${source === "voice" ? "dictation" : "draft"} below into the prompt they would have typed with care to the coding agent of this thread. Do not carry it out and do not answer it.`,
    "",
    "Rules:",
    "- <thread> is the only source for what the author refers to. When it settles a vague reference (\"it\", \"the other one\", \"the second point\"), write what it names: the file, feature, decision or message.",
    "- When <thread> does not settle a reference (\"the usual machine\", \"my other project\"), or there is no <thread>, keep the author's own words for it. Never fill it in from anything else you know about the author, their projects, machines, tools or rules, and do not ask the agent to go and find out.",
    "- <project> only gives names and paths. It never decides what a vague reference means.",
    "- Never state a decision, an approval or a choice the author did not express. A correction (\"I meant X, not Y\") says what they meant, and nothing about what to do with X.",
    "- Fix speech-to-text errors when the context shows the right word.",
    "- Keep the author's language (French stays French). Keep file paths, URLs, symbols, branches and constraints verbatim.",
    "- Match the size of the ask: a reply, a question or a small follow-up stays 1 to 5 crisp lines. A feature, bug, refactor or architecture ask gets precise engineering terms, the inputs to inspect, edge cases and how to verify the result.",
    "- For real implementation tasks, ask the agent to settle by a test the choices a test can settle, and to leave product choices to the author.",
    "- No invented requirement, no filler, and no note on how you read the author's words.",
    ...extraRules,
    "",
    ...sections,
  ].join("\n");
}

export function applyReframedText<M extends MentionSpan>(
  current: DraftLike<M>,
  rewritten: string,
): { text: string; mentions: M[] } {
  const clean = rewritten.trim();
  if (current.mentions.length === 0) {
    return { text: clean, mentions: [] };
  }

  const sorted = [...current.mentions].sort((a, b) => a.from - b.from);
  const rebased: M[] = [];
  let prefix = "";

  for (const mention of sorted) {
    const slice = current.text.slice(mention.from, mention.to);
    if (!slice) continue;
    if (prefix.length > 0) prefix += " ";
    const from = prefix.length;
    prefix += slice;
    const to = prefix.length;
    rebased.push({ ...mention, from, to });
  }

  if (!prefix) {
    return { text: clean, mentions: [] };
  }
  return {
    text: `${prefix}\n\n${clean}`,
    mentions: rebased,
  };
}
