import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom-dev/plugin-sdk";

type ReasoningLevel = NonNullable<Parameters<RoomPluginApi["sdk"]["threads"]["spawn"]>[0]["reasoningLevel"]>;
import { z } from "zod";
import {
  DEFAULT_MIN_VOICE_WORDS,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  DEFAULT_REASONING,
  PROJECT_CACHE_TTL_MS,
  USAGE_CACHE_TTL_MS,
  WARM_IDLE_TTL_MS,
  WARM_MAX_TURNS,
  type HelperCandidate,
  type ProviderUsageEntryLike,
  buildReframePrompt,
  extractRewrittenPrompt,
  filterProjectFiles,
  formatThreadContext,
  isIgnoredProjectEntry,
  isTransientHelperError,
  shouldAutoReframeVoice,
  selectHelperCandidates,
} from "./lib";

export const rpcContract = defineRpcContract({
  reframe: {
    input: z.object({
      text: z.string().min(1).max(16_000),
      source: z.enum(["voice", "text"]),
      projectId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
      requestId: z.string().max(100).optional(),
    }),
    output: z.object({
      rewritten: z.string().min(1),
      skipped: z.boolean(),
      providerId: z.string(),
      model: z.string(),
      warmHit: z.boolean(),
      usedThreadContext: z.boolean(),
      usedProjectContext: z.boolean(),
    }),
  },
  cancel: {
    input: z.object({
      requestId: z.string().min(1).max(100),
    }),
    output: z.object({
      cancelled: z.boolean(),
    }),
  },
});

const REFRAME_TIMEOUT_MS = 45_000;
const TRANSIENT_RETRY_DELAY_MS = 1_500;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("Reframe cancelled."));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Reframe cancelled."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface WarmThreadState {
  threadId: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  turnsUsed: number;
  lastUsedAt: number;
}

interface ActiveRequest {
  threadId: string | null;
  aborted: boolean;
  controller: AbortController;
}

interface ProjectCacheEntry {
  expiresAt: number;
  projectName: string | null;
  projectSummary: string | null;
}

export default function voicePromptPlugin(room: RoomPluginApi) {
  const settings = room.settings.define({
    autoReframeVoice: {
      type: "boolean",
      label: "Auto-reframe Voice Mode transcripts",
      description:
        "Automatically reframe & sharpen transcripts from Cloudroom Voice Mode using a separate hidden helper agent with thread + project context.",
      default: true,
    },
    minVoiceWords: {
      type: "number",
      label: "Minimum voice words to auto-reframe",
      description: "Voice messages shorter than this word count (e.g. 'yes', 'looks good') send raw immediately (0 = always reframe).",
      default: DEFAULT_MIN_VOICE_WORDS,
    },
    extraRules: {
      type: "string",
      label: "Extra rewrite rules",
      description:
        "Optional rules added to the rewriter's instructions, one per line (for example: \"End build tasks with: run the tests before you finish.\").",
      experimental_multiline: true,
      default: "",
    },
    routingMode: {
      type: "select",
      label: "Helper routing mode",
      description:
        "Auto tries Gemini 4 Neon (Antigravity), then Claude Haiku 5.5 (Claude Code), among the providers you are signed in to; it puts Haiku first once Gemini is at 80% of a usage limit and skips providers at 100%. Fixed uses the provider and model below, with the other one as backup.",
      options: ["auto", "fixed"],
      experimental_optionLabels: { auto: "Auto", fixed: "Fixed" },
      default: "auto",
    },
    providerId: {
      type: "string",
      label: "Fixed helper provider",
      description: "Provider id used in fixed mode, as listed by `room-cli provider list` (for example acp-antigravity or claude-code).",
      default: DEFAULT_PROVIDER,
    },
    model: {
      type: "string",
      label: "Fixed helper model",
      description: "Model id used in fixed mode (for example gemini-4-neon or claude-haiku-5-5).",
      default: DEFAULT_MODEL,
    },
    reasoningLevel: {
      type: "select",
      label: "Helper reasoning level",
      description: "Reasoning level for the helper agent. Low is fastest.",
      options: ["low", "medium", "high"],
      experimental_optionLabels: { low: "Low", medium: "Medium", high: "High" },
      default: DEFAULT_REASONING,
    },
  });

  let warmThread: WarmThreadState | null = null;
  let helperQueue: Promise<unknown> = Promise.resolve();
  let cachedPersonalProjectId: string | null = null;
  let usageCache: { expiresAt: number; data: Record<string, ProviderUsageEntryLike> } | null = null;
  let providersCache: { expiresAt: number; ids: ReadonlySet<string> } | null = null;
  let warmIdleTimer: ReturnType<typeof setTimeout> | null = null;
  const projectCache = new Map<string, ProjectCacheEntry>();
  const activeRequests = new Map<string, ActiveRequest>();

  async function deleteThreadQuietly(threadId: string, stopFirst = false): Promise<void> {
    if (stopFirst) {
      await room.sdk.threads.stop({ threadId }).catch(() => undefined);
    }
    await room.sdk.threads.delete({ threadId, childThreadsConfirmed: true }).catch((err) => {
      room.log.warn(`failed to delete hidden reframe thread ${threadId}: ${String(err)}`);
    });
  }

  async function dropWarmThread(stopFirst = false): Promise<void> {
    const current = warmThread;
    warmThread = null;
    if (current) {
      await deleteThreadQuietly(current.threadId, stopFirst);
    }
  }

  // Deletes the reusable helper thread once it has sat idle for WARM_IDLE_TTL_MS, so no hidden thread lingers.
  function scheduleWarmIdleDrop(): void {
    if (warmIdleTimer) clearTimeout(warmIdleTimer);
    warmIdleTimer = setTimeout(() => {
      warmIdleTimer = null;
      void runSerialized(async () => {
        if (warmThread && Date.now() - warmThread.lastUsedAt >= WARM_IDLE_TTL_MS) {
          await dropWarmThread(false);
        }
      });
    }, WARM_IDLE_TTL_MS);
    warmIdleTimer.unref?.();
  }

  room.onDispose(async () => {
    if (warmIdleTimer) clearTimeout(warmIdleTimer);
    for (const req of activeRequests.values()) {
      req.aborted = true;
      req.controller.abort();
      if (req.threadId && req.threadId !== warmThread?.threadId) {
        await deleteThreadQuietly(req.threadId, true);
      }
    }
    activeRequests.clear();
    await dropWarmThread(true);
  });

  async function resolvePersonalProjectId(): Promise<string> {
    if (cachedPersonalProjectId) return cachedPersonalProjectId;
    const projects = await room.sdk.projects.list({ includePersonal: true });
    // The helper runs in the Personal project so it never touches a worktree of a real project.
    const personal = projects.find((p) => p.kind === "personal");
    if (!personal) throw new Error("Voice Prompt needs Cloudroom's Personal project to run its helper agent.");
    cachedPersonalProjectId = personal.id;
    return personal.id;
  }

  async function getAvailableProvidersCached(): Promise<ReadonlySet<string> | null> {
    const now = Date.now();
    if (providersCache && providersCache.expiresAt > now) return providersCache.ids;
    try {
      const providers = await room.sdk.providers.list();
      const ids = new Set(providers.filter((p) => p.available).map((p) => p.id));
      providersCache = { expiresAt: now + USAGE_CACHE_TTL_MS, ids };
      return ids;
    } catch (err) {
      room.log.warn(`provider lookup failed: ${String(err)}`);
      return null;
    }
  }

  async function getUsageLimitsCached(): Promise<Record<string, ProviderUsageEntryLike> | null> {
    const now = Date.now();
    if (usageCache && usageCache.expiresAt > now) return usageCache.data;
    try {
      const raw = await room.sdk.system.usageLimits();
      if (raw && typeof raw === "object") {
        const data = raw as unknown as Record<string, ProviderUsageEntryLike>;
        usageCache = { expiresAt: now + USAGE_CACHE_TTL_MS, data };
        return data;
      }
    } catch (err) {
      room.log.warn(`usageLimits lookup failed: ${String(err)}`);
    }
    return null;
  }

  async function gatherThreadContext(threadId: string | null | undefined): Promise<{
    threadTitle: string | null;
    threadContext: string | null;
    threadProjectId: string | null;
  }> {
    if (!threadId) {
      return { threadTitle: null, threadContext: null, threadProjectId: null };
    }
    const [threadRes, outlineRes] = await Promise.all([
      room.sdk.threads.get({ threadId }).catch(() => null),
      room.sdk.threads.conversationOutline({ threadId }).catch(() => null),
    ]);
    const threadTitle = threadRes?.title ?? null;
    const threadProjectId = threadRes?.projectId ?? null;
    const threadContext = outlineRes ? formatThreadContext(outlineRes.items, 6, 1_600) : null;
    return { threadTitle, threadContext, threadProjectId };
  }

  async function readSnippetFile(projectId: string, path: string, maxChars: number): Promise<string | null> {
    try {
      const res = await room.sdk.projects.fileContent({ projectId, path });
      if (res.contentEncoding !== "utf8" || !res.content.trim()) return null;
      const trimmed = res.content.trim();
      return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n...` : trimmed;
    } catch {
      return null;
    }
  }

  async function readLocalSnippetFile(rootDir: string, filename: string, maxChars: number): Promise<string | null> {
    try {
      const raw = await readFile(join(rootDir, filename), "utf8");
      const trimmed = raw.trim();
      if (!trimmed) return null;
      return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n...` : trimmed;
    } catch {
      return null;
    }
  }

  async function resolveLocalProjectRoot(
    sources: readonly { type?: string; path?: string; isDefault?: boolean }[] | null | undefined,
  ): Promise<string | null> {
    if (!Array.isArray(sources) || sources.length === 0) return null;
    const ordered = [...sources].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
    for (const src of ordered) {
      if (typeof src.path !== "string" || !src.path.trim()) continue;
      try {
        // Resolve symlinks safely via realpath so symlinked project roots never hit host-daemon's list_files crash.
        const resolved = await realpath(src.path);
        const info = await stat(resolved);
        if (info.isDirectory()) return resolved;
      } catch {
        // Source lives on another host or does not exist locally.
      }
    }
    return null;
  }

  async function listLocalTopFiles(rootDir: string, maxCount = 20): Promise<string[]> {
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      const topFiles: string[] = [];
      const topDirs: string[] = [];

      for (const entry of entries) {
        if (isIgnoredProjectEntry(entry.name)) continue;
        if (entry.isDirectory()) {
          topDirs.push(entry.name);
        } else if (entry.isFile()) {
          topFiles.push(entry.name);
        }
      }

      topFiles.sort();
      topDirs.sort();

      const out: string[] = [];
      for (const d of topDirs) {
        out.push(`${d}/`);
        if (out.length >= maxCount) return out;
      }
      for (const f of topFiles) {
        out.push(f);
        if (out.length >= maxCount) return out;
      }
      return out;
    } catch {
      return [];
    }
  }

  async function gatherProjectContext(projectId: string | null | undefined): Promise<{
    projectName: string | null;
    projectSummary: string | null;
  }> {
    if (!projectId || projectId === cachedPersonalProjectId) {
      return { projectName: null, projectSummary: null };
    }
    const now = Date.now();
    const cached = projectCache.get(projectId);
    if (cached && cached.expiresAt > now) {
      return { projectName: cached.projectName, projectSummary: cached.projectSummary };
    }

    const project = await room.sdk.projects.get({ projectId }).catch(() => null);
    const projectName = project?.name ?? null;
    const localRoot = await resolveLocalProjectRoot(project?.sources);

    let topFiles: string[] = [];
    let agentsMd: string | null = null;
    let readmeMd: string | null = null;
    let manifest: { label: string; text: string } | null = null;

    if (localRoot) {
      const [files, agents, readme, pkg, pyproject] = await Promise.all([
        listLocalTopFiles(localRoot, 20),
        readLocalSnippetFile(localRoot, "AGENTS.md", 1_000),
        readLocalSnippetFile(localRoot, "README.md", 800),
        readLocalSnippetFile(localRoot, "package.json", 650),
        readLocalSnippetFile(localRoot, "pyproject.toml", 650),
      ]);
      topFiles = files;
      agentsMd = agents;
      readmeMd = readme;
      if (pkg) manifest = { label: "package.json", text: pkg };
      else if (pyproject) manifest = { label: "pyproject.toml", text: pyproject };
    } else {
      const [filesRes, agents, readme, pkg] = await Promise.all([
        room.sdk.projects.files({ projectId }).catch(() => null),
        readSnippetFile(projectId, "AGENTS.md", 1_000),
        readSnippetFile(projectId, "README.md", 800),
        readSnippetFile(projectId, "package.json", 650),
      ]);
      if (filesRes && Array.isArray(filesRes.files) && filesRes.files.length > 0) {
        topFiles = filterProjectFiles(filesRes.files, 20);
      }
      agentsMd = agents;
      readmeMd = readme;
      if (pkg) manifest = { label: "package.json", text: pkg };
    }

    const parts: string[] = [];
    if (topFiles.length > 0) {
      parts.push(`Top code/config entries: ${topFiles.join(", ")}`);
    }
    if (agentsMd) parts.push(`AGENTS.md excerpt:\n${agentsMd}`);
    else if (readmeMd) parts.push(`README.md excerpt:\n${readmeMd}`);
    if (manifest) parts.push(`${manifest.label} excerpt:\n${manifest.text}`);

    const projectSummary = parts.length > 0 ? parts.join("\n\n") : null;
    projectCache.set(projectId, {
      expiresAt: now + PROJECT_CACHE_TTL_MS,
      projectName,
      projectSummary,
    });
    return { projectName, projectSummary };
  }

  async function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = helperQueue;
    let release!: () => void;
    helperQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function runWithCandidate(params: {
    personalProjectId: string;
    candidate: HelperCandidate;
    prompt: string;
    activeReq: ActiveRequest;
  }): Promise<{ rewritten: string; warmHit: boolean }> {
    const { personalProjectId, candidate, prompt, activeReq } = params;
    const now = Date.now();

    const canReuseWarm =
      warmThread !== null &&
      warmThread.providerId === candidate.providerId &&
      warmThread.model === candidate.model &&
      warmThread.reasoningLevel === candidate.reasoningLevel &&
      warmThread.turnsUsed < WARM_MAX_TURNS &&
      now - warmThread.lastUsedAt < WARM_IDLE_TTL_MS;

    if (warmThread && !canReuseWarm) {
      await dropWarmThread(false);
    }

    if (activeReq.aborted) {
      throw new Error("Reframe cancelled.");
    }

    const spawnHelper = async (): Promise<string> => {
      const spawned = await room.sdk.threads.spawn({
        projectId: personalProjectId,
        environment: { type: "project-default" },
        providerId: candidate.providerId,
        model: candidate.model,
        reasoningLevel: candidate.reasoningLevel as ReasoningLevel,
        prompt,
        title: "Prompt reframe (helper)",
        visibility: "hidden",
      });
      activeReq.threadId = spawned.id;
      warmThread = {
        threadId: spawned.id,
        providerId: candidate.providerId,
        model: candidate.model,
        reasoningLevel: candidate.reasoningLevel,
        turnsUsed: 0,
        lastUsedAt: Date.now(),
      };
      return spawned.id;
    };

    let threadId: string;
    let warmHit = false;

    if (canReuseWarm && warmThread) {
      threadId = warmThread.threadId;
      activeReq.threadId = threadId;
      warmHit = true;
      try {
        await room.sdk.threads.send({
          threadId,
          mode: "start",
          input: [{ type: "text", text: prompt, mentions: [] }],
        });
      } catch {
        // Warm thread disappeared or died; drop and cold-spawn once.
        await dropWarmThread(false);
        warmHit = false;
        threadId = await spawnHelper();
      }
    } else {
      threadId = await spawnHelper();
    }

    try {
      await room.sdk.threads.wait({
        threadId,
        status: "idle",
        timeoutMs: REFRAME_TIMEOUT_MS,
        signal: activeReq.controller.signal,
      });

      if (activeReq.aborted) {
        throw new Error("Reframe cancelled.");
      }

      const out = await room.sdk.threads.output({ threadId });
      const rewritten = extractRewrittenPrompt(out.output);
      if (!rewritten) {
        throw new Error("Helper agent returned an empty rewrite.");
      }

      if (warmThread && warmThread.threadId === threadId) {
        warmThread.turnsUsed += 1;
        warmThread.lastUsedAt = Date.now();
        if (warmThread.turnsUsed >= WARM_MAX_TURNS) {
          await dropWarmThread(false);
        } else {
          scheduleWarmIdleDrop();
        }
      }
      return { rewritten, warmHit };
    } catch (err) {
      // Any error, timeout, or cancel tears down the warm thread cleanly so state never corrupts.
      if (warmThread?.threadId === threadId) {
        await dropWarmThread(true);
      } else {
        await deleteThreadQuietly(threadId, true);
      }
      throw err;
    }
  }

  room.rpc.register(rpcContract, {
    async cancel({ requestId }) {
      const req = activeRequests.get(requestId);
      if (!req) return { cancelled: false };
      req.aborted = true;
      req.controller.abort();
      if (req.threadId) {
        await room.sdk.threads.stop({ threadId: req.threadId }).catch(() => undefined);
      }
      return { cancelled: true };
    },

    async reframe({ text, source, projectId, threadId, requestId }) {
      const cfg = await settings.get();
      const autoReframeVoice = cfg.autoReframeVoice !== false;
      const minVoiceWords =
        typeof cfg.minVoiceWords === "number" && Number.isFinite(cfg.minVoiceWords) && cfg.minVoiceWords >= 0
          ? Math.floor(cfg.minVoiceWords)
          : DEFAULT_MIN_VOICE_WORDS;

      // Enforce voice settings server-side too (avoids frontend cold-load settings races).
      if (source === "voice" && (!autoReframeVoice || !shouldAutoReframeVoice(text, minVoiceWords))) {
        return {
          rewritten: text.trim(),
          skipped: true,
          providerId: "none",
          model: "none",
          warmHit: false,
          usedThreadContext: false,
          usedProjectContext: false,
        };
      }

      const routingMode = cfg.routingMode === "fixed" ? "fixed" : "auto";
      const providerId =
        typeof cfg.providerId === "string" && cfg.providerId.trim() ? cfg.providerId.trim() : DEFAULT_PROVIDER;
      const model = typeof cfg.model === "string" && cfg.model.trim() ? cfg.model.trim() : DEFAULT_MODEL;
      const reasoningLevel =
        typeof cfg.reasoningLevel === "string" && cfg.reasoningLevel.trim()
          ? cfg.reasoningLevel.trim()
          : DEFAULT_REASONING;
      const extraRules = typeof cfg.extraRules === "string" ? cfg.extraRules : "";

      const reqKey = requestId ?? `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const activeReq: ActiveRequest = {
        threadId: null,
        aborted: false,
        controller: new AbortController(),
      };
      activeRequests.set(reqKey, activeReq);

      try {
        const [personalProjectId, threadInfo, usageMap, availableProviders] = await Promise.all([
          resolvePersonalProjectId(),
          gatherThreadContext(threadId),
          getUsageLimitsCached(),
          getAvailableProvidersCached(),
        ]);

        const effectiveProjectId = projectId ?? threadInfo.threadProjectId;
        const projectInfo = await gatherProjectContext(effectiveProjectId);

        const prompt = buildReframePrompt({
          rawText: text,
          source,
          projectName: projectInfo.projectName,
          projectSummary: projectInfo.projectSummary,
          threadTitle: threadInfo.threadTitle,
          threadContext: threadInfo.threadContext,
          extraRules,
        });

        const candidates = selectHelperCandidates(usageMap, {
          routingMode,
          providerId,
          model,
          reasoningLevel,
          availableProviders,
        });
        if (candidates.length === 0) {
          throw new Error(
            "No helper agent is available: sign in to Antigravity or Claude Code, or set Voice Prompt to fixed mode with a provider you use.",
          );
        }

        const usedThreadContext = Boolean(threadInfo.threadContext);
        const usedProjectContext = Boolean(projectInfo.projectSummary || projectInfo.projectName);

        return await runSerialized(async () => {
          let lastErr: unknown = null;
          for (const candidate of candidates) {
            for (let attempt = 0; attempt < 2; attempt++) {
              if (activeReq.aborted) throw new Error("Reframe cancelled.");
              try {
                const { rewritten, warmHit } = await runWithCandidate({
                  personalProjectId,
                  candidate,
                  prompt,
                  activeReq,
                });
                return {
                  rewritten,
                  skipped: false,
                  providerId: candidate.providerId,
                  model: candidate.model,
                  warmHit,
                  usedThreadContext,
                  usedProjectContext,
                };
              } catch (err) {
                lastErr = err;
                if (activeReq.aborted) throw err;
                const retryable = attempt === 0 && isTransientHelperError(err);
                room.log.warn(
                  `helper ${candidate.providerId}/${candidate.model} failed (attempt ${attempt + 1}${retryable ? ", retrying" : ""}): ${String(err)}`,
                );
                if (retryable) {
                  await sleepWithAbort(TRANSIENT_RETRY_DELAY_MS, activeReq.controller.signal);
                  continue;
                }
                break;
              }
            }
          }
          throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "All helper candidates failed."));
        });
      } finally {
        activeRequests.delete(reqKey);
      }
    },
  });

  room.log.info("loaded");
}
