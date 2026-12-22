export const VOICE_FRESHNESS_MS = 15_000;
export const DEFAULT_PROVIDER = "acp-antigravity";
export const DEFAULT_MODEL = "gemini-4-neon";
export const DEFAULT_REASONING = "low";
export const FALLBACK_PROVIDER = "claude-code";
export const FALLBACK_MODEL = "claude-haiku-5-5";
export const DEFAULT_MIN_VOICE_WORDS = 5;
export const WARM_MAX_TURNS = 8;
export const WARM_IDLE_TTL_MS = 10 * 60_000;
export const PROJECT_CACHE_TTL_MS = 60_000;
export const USAGE_CACHE_TTL_MS = 30_000;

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

export interface ConversationTurn {
  role: "user" | "assistant";
  preview: string;
}

export interface UsageWindowLike {
  label?: string | null;
  usedPercent?: number | null;
}

export interface ProviderUsageEntryLike {
  status?: string | null;
  windows?: readonly UsageWindowLike[] | null;
}

export interface HelperCandidate {
  providerId: string;
  model: string;
  reasoningLevel: string;
}

export interface HelperIsolationScope {
  readonly targetThreadId: string | null;
  readonly targetProjectId: string | null;
}

export interface WarmHelperLike {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: string;
  readonly targetThreadId: string;
  readonly targetProjectId: string | null;
  readonly turnsUsed: number;
  readonly lastUsedAt: number;
}

export interface VoiceTargetContext {
  readonly composerKey: string | null;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

export interface ComposerSnapshotLike {
  readonly key: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly lastActiveSeq: number;
}

export interface DomComposerCandidate {
  readonly composerKey: string | null;
  readonly hasThreadAttr: boolean;
  readonly domThreadId: string | null;
  readonly voiceActive: boolean;
  readonly transcribing: boolean;
  readonly hasFocus: boolean;
  readonly inFocusedPane: boolean;
}

export function isVoiceTranscriptionUrl(url: string): boolean {
  if (/[?&]part=/i.test(url)) return false;
  return (
    /\/api\/v1\/system\/voice-transcription(?:\/|\?|$)/.test(url) ||
    /\/__cloud\/transcribe(?:\?|$)/.test(url)
  );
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

export function extractCloudTranscribeChunkKey(url: string): string | null {
  if (!/\/__cloud\/transcribe\?/.test(url) || !/[?&]part=/i.test(url)) return null;
  const query = url.slice(url.indexOf("?") + 1).split("#")[0] ?? "";
  const params = new URLSearchParams(query);
  const key = params.get("key")?.trim();
  return key ? key : null;
}

export function extractVoiceRecordingKey(clientId: string | null | undefined): string | null {
  if (typeof clientId !== "string") return null;
  const trimmed = clientId.trim();
  if (!trimmed) return null;
  const dash = trimmed.indexOf("-");
  const base = dash > 0 ? trimmed.slice(0, dash) : trimmed;
  return base || null;
}

export function resolveEffectiveProjectId(params: {
  targetThreadId: string | null;
  requestedProjectId: string | null;
  threadFound: boolean;
  threadProjectId: string | null;
  personalProjectId: string;
}): string | null {
  const raw = params.targetThreadId
    ? (params.threadFound ? params.threadProjectId : null)
    : params.requestedProjectId;
  if (!raw || raw === params.personalProjectId) return null;
  return raw;
}

export function canReuseWarmHelper(
  warm: WarmHelperLike | null,
  candidate: HelperCandidate,
  scope: HelperIsolationScope,
  now: number,
): boolean {
  if (!warm) return false;
  if (!scope.targetThreadId) return false;
  if (warm.targetThreadId !== scope.targetThreadId) return false;
  if (warm.targetProjectId !== scope.targetProjectId) return false;
  if (warm.providerId !== candidate.providerId) return false;
  if (warm.model !== candidate.model) return false;
  if (warm.reasoningLevel !== candidate.reasoningLevel) return false;
  if (warm.turnsUsed >= WARM_MAX_TURNS) return false;
  if (now - warm.lastUsedAt >= WARM_IDLE_TTL_MS) return false;
  return true;
}

function candidateContextFromDom(
  candidate: DomComposerCandidate,
  mountedByKey: ReadonlyMap<string, ComposerSnapshotLike>,
): VoiceTargetContext {
  if (candidate.composerKey) {
    const meta = mountedByKey.get(candidate.composerKey);
    if (meta) {
      return {
        composerKey: meta.key,
        projectId: meta.projectId,
        threadId: meta.threadId,
      };
    }
  }
  if (candidate.domThreadId) {
    return {
      composerKey: candidate.composerKey,
      projectId: null,
      threadId: candidate.domThreadId,
    };
  }
  return {
    composerKey: candidate.composerKey,
    projectId: null,
    threadId: null,
  };
}

function pickBestDomCandidate(
  candidates: readonly DomComposerCandidate[],
  mountedByKey: ReadonlyMap<string, ComposerSnapshotLike>,
  activeJobComposerKeys?: ReadonlySet<string>,
): DomComposerCandidate | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  let best = candidates[0];
  let bestScore = -1;
  let bestSeq = -1;
  for (const c of candidates) {
    const alreadyBound = Boolean(c.composerKey && activeJobComposerKeys?.has(c.composerKey));
    const score =
      (c.transcribing ? 8 : 0) +
      (!alreadyBound ? 4 : 0) +
      (c.inFocusedPane ? 2 : 0) +
      (c.hasFocus ? 1 : 0);
    const seq = c.composerKey ? (mountedByKey.get(c.composerKey)?.lastActiveSeq ?? 0) : 0;
    if (score > bestScore || (score === bestScore && seq > bestSeq)) {
      best = c;
      bestScore = score;
      bestSeq = seq;
    }
  }
  return best;
}

export function resolveVoiceTargetContext(params: {
  domCandidates: readonly DomComposerCandidate[];
  mountedByKey: ReadonlyMap<string, ComposerSnapshotLike>;
  activeJobComposerKeys?: ReadonlySet<string>;
  urlThreadId: string | null;
}): VoiceTargetContext {
  const { domCandidates, mountedByKey, activeJobComposerKeys, urlThreadId } = params;

  const voiceActive = domCandidates.filter((c) => c.voiceActive);
  if (voiceActive.length > 0) {
    const chosen = pickBestDomCandidate(voiceActive, mountedByKey, activeJobComposerKeys)!;
    return candidateContextFromDom(chosen, mountedByKey);
  }

  const focused = domCandidates.filter((c) => c.hasFocus);
  if (focused.length > 0) {
    const chosen = pickBestDomCandidate(focused, mountedByKey, activeJobComposerKeys)!;
    return candidateContextFromDom(chosen, mountedByKey);
  }

  const inFocusedPane = domCandidates.filter((c) => c.inFocusedPane);
  if (inFocusedPane.length > 0) {
    const chosen = pickBestDomCandidate(inFocusedPane, mountedByKey, activeJobComposerKeys)!;
    return candidateContextFromDom(chosen, mountedByKey);
  }

  if (domCandidates.length > 0) {
    let bestConnected: DomComposerCandidate | null = null;
    let bestSeq = 0;
    for (const c of domCandidates) {
      if (!c.composerKey) continue;
      const meta = mountedByKey.get(c.composerKey);
      if (meta && meta.lastActiveSeq > bestSeq) {
        bestConnected = c;
        bestSeq = meta.lastActiveSeq;
      }
    }
    if (bestConnected) {
      return candidateContextFromDom(bestConnected, mountedByKey);
    }
    const matchingUrl = urlThreadId
      ? domCandidates.find((c) => {
          const meta = c.composerKey ? mountedByKey.get(c.composerKey) : null;
          return (meta?.threadId ?? c.domThreadId) === urlThreadId;
        })
      : null;
    if (matchingUrl) {
      return candidateContextFromDom(matchingUrl, mountedByKey);
    }
    if (domCandidates.length === 1) {
      return candidateContextFromDom(domCandidates[0], mountedByKey);
    }
  }

  let bestMounted: ComposerSnapshotLike | null = null;
  for (const meta of mountedByKey.values()) {
    if (meta.lastActiveSeq > 0 && (!bestMounted || meta.lastActiveSeq > bestMounted.lastActiveSeq)) {
      bestMounted = meta;
    }
  }
  if (!bestMounted && urlThreadId) {
    for (const meta of mountedByKey.values()) {
      if (meta.threadId === urlThreadId) {
        bestMounted = meta;
        break;
      }
    }
  }
  if (!bestMounted && mountedByKey.size === 1) {
    bestMounted = mountedByKey.values().next().value ?? null;
  }
  if (bestMounted) {
    return {
      composerKey: bestMounted.key,
      projectId: bestMounted.projectId,
      threadId: bestMounted.threadId,
    };
  }

  return { composerKey: null, projectId: null, threadId: urlThreadId };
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
  if (!normTranscript) return false;
  const normDraft = normalizeWhitespace(draftText);
  if (!normDraft) return false;
  if (normDraft.includes(normTranscript)) return true;
  if (normTranscript.length >= 24) {
    const head = normTranscript.slice(0, 24);
    const tail = normTranscript.slice(-24);
    return normDraft.includes(head) || normDraft.includes(tail);
  }
  return false;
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

export function isTransientHelperError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
  return /ThreadWaitUnreachableError|status error|Host is not connected|host_unavailable|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed/i.test(
    msg,
  );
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

export function maxApplicableUsagePercent(
  providerId: string,
  entry: ProviderUsageEntryLike | null | undefined,
): number | null {
  if (!entry) return null;
  if (entry.status && entry.status !== "ok") return 100;
  const windows = entry.windows;
  if (!Array.isArray(windows) || windows.length === 0) return null;

  let maxPct: number | null = null;
  for (const w of windows) {
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
    // Antigravity's "Weekly · 3P" window applies only to Opus 5.5, not Gemini.
    if (providerId === "acp-antigravity" && typeof w.label === "string" && /\b3p\b/i.test(w.label)) {
      continue;
    }
    maxPct = maxPct === null ? w.usedPercent : Math.max(maxPct, w.usedPercent);
  }
  return maxPct;
}

// Orders the helper agents to try. `availableProviders` is the set of signed-in providers
// (null when unknown); providers outside it are never tried, except a fixed provider the user named.
export function selectHelperCandidates(
  usageByProvider: Readonly<Record<string, ProviderUsageEntryLike | undefined>> | null,
  options: {
    routingMode: "auto" | "fixed";
    providerId: string;
    model: string;
    reasoningLevel: string;
    availableProviders?: ReadonlySet<string> | null;
  },
): HelperCandidate[] {
  const available = options.availableProviders ?? null;
  const isAvailable = (c: HelperCandidate) => available === null || available.has(c.providerId);
  const gemini: HelperCandidate = {
    providerId: DEFAULT_PROVIDER,
    model: DEFAULT_MODEL,
    reasoningLevel: options.reasoningLevel || DEFAULT_REASONING,
  };
  const haiku: HelperCandidate = {
    providerId: FALLBACK_PROVIDER,
    model: FALLBACK_MODEL,
    reasoningLevel: options.reasoningLevel || DEFAULT_REASONING,
  };

  const pct = (pid: string): number | null =>
    usageByProvider ? maxApplicableUsagePercent(pid, usageByProvider[pid]) : null;
  const isExhausted = (pid: string): boolean => {
    const p = pct(pid);
    return p !== null && p >= 100;
  };

  if (options.routingMode === "fixed") {
    const primary: HelperCandidate = {
      providerId: options.providerId,
      model: options.model,
      reasoningLevel: options.reasoningLevel || DEFAULT_REASONING,
    };
    const backup = primary.providerId === FALLBACK_PROVIDER ? gemini : haiku;
    const ordered = [primary, ...(isAvailable(backup) ? [backup] : [])];
    const notExhausted = ordered.filter((c) => !isExhausted(c.providerId));
    return notExhausted.length > 0 ? notExhausted : ordered;
  }

  // Auto mode: Gemini 4 Neon first; Haiku 5.5 first once Gemini is at 80% or more and Claude is not.
  const gemPct = pct(DEFAULT_PROVIDER);
  const claudePct = pct(FALLBACK_PROVIDER);
  const preferHaiku = gemPct !== null && gemPct >= 80 && (claudePct === null || claudePct < 80);

  return (preferHaiku ? [haiku, gemini] : [gemini, haiku]).filter(
    (c) => isAvailable(c) && !isExhausted(c.providerId),
  );
}

export function formatThreadContext(
  items: readonly ConversationTurn[],
  maxItems = 6,
  maxChars = 1_600,
): string | null {
  if (items.length === 0) return null;
  const recent = items.slice(-maxItems);
  const lines: string[] = [];
  let total = 0;
  for (const item of recent) {
    const clean = item.preview.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const line = `- ${item.role}: ${clean}`;
    if (total + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export function buildReframePrompt(options: {
  rawText: string;
  source: "voice" | "text";
  projectName?: string | null;
  projectSummary?: string | null;
  threadTitle?: string | null;
  threadContext?: string | null;
  extraRules?: string | null;
}): string {
  const { rawText, source, projectName, projectSummary, threadTitle, threadContext } = options;
  const extraRules = (options.extraRules ?? "")
    .split("\n")
    .map((line) => line.trim().replace(/^-\s*/, ""))
    .filter(Boolean)
    .map((line) => `- ${line}`);

  const contextBlocks: string[] = [];
  if (projectName) contextBlocks.push(`Project: ${projectName}`);
  if (projectSummary) contextBlocks.push(`Project context:\n${projectSummary}`);
  if (threadTitle) contextBlocks.push(`Current thread title: ${threadTitle}`);
  if (threadContext) contextBlocks.push(`Recent messages in this thread:\n${threadContext}`);

  return [
    "Treat this message as a completely independent prompt-rewrite request (ignore any earlier turns in this helper session). Do NOT use any tools, do NOT inspect files, and do NOT execute the task.",
    "Rewrite the user's raw prompt below using Reframe + Sharpen so the coding agent in this thread understands it precisely on the first try.",
    "",
    "Rules:",
    "- Use the Project context and Recent messages so the rewrite names the actual codebase, files, components, and ongoing work.",
    "- Keep the user's original language (English stays English, French stays French) and preserve explicit file paths, URLs, symbols, branches, and constraints verbatim.",
    "- Match proportionality: small follow-ups/questions stay surgical (2-5 crisp lines); features, bugs, refactors, or architecture asks get exact engineering terminology, raw inputs to inspect, concrete methods, edge cases, and outside verification proof.",
    "- For real implementation tasks, ask the agent to prototype/test choices an experiment can settle and leave product/preference choices to the user.",
    "- No invented requirements, no filler, no meta commentary.",
    ...extraRules,
    "- Return ONLY the final rewritten prompt wrapped inside <rewritten_prompt>...</rewritten_prompt> tags.",
    "",
    `Input source: ${source}`,
    ...(contextBlocks.length > 0 ? ["", ...contextBlocks] : []),
    "",
    "Raw user prompt:",
    "<raw_prompt>",
    rawText.trim(),
    "</raw_prompt>",
  ].join("\n");
}

export function extractRewrittenPrompt(rawOutput: string | null | undefined): string | null {
  if (!rawOutput || typeof rawOutput !== "string") return null;
  const tagged = rawOutput.match(/<rewritten_prompt>([\s\S]*?)<\/rewritten_prompt>/i);
  if (tagged) {
    const inner = tagged[1].trim();
    return inner.length > 0 ? inner : null;
  }
  // Only a reply that is one fenced block as a whole; a fence inside a prompt is part of the prompt.
  const fenced = rawOutput.trim().match(/^```(?:draft|markdown|md|text)?\n([\s\S]*?)\n```$/i);
  if (fenced) {
    const inner = fenced[1].trim();
    return inner.length > 0 ? inner : null;
  }
  const stripped = rawOutput.trim();
  return stripped.length > 0 ? stripped : null;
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
