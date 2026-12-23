import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  BACKUP_MODEL,
  DEFAULT_MIN_VOICE_WORDS,
  DEFAULT_MODEL,
  DEFAULT_REASONING,
  PROJECT_CACHE_TTL_MS,
  buildReframePrompt,
  filterProjectFiles,
  formatThreadContext,
  isIgnoredProjectEntry,
  shouldAutoReframeVoice,
} from "./lib";
import { findModel, modelOptions, rankModels, type ServiceModels } from "./models";

export const rpcContract = defineRpcContract({
  reframe: {
    input: z.object({
      text: z.string().min(1).max(16_000),
      source: z.enum(["voice", "text"]),
      projectId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
    }),
    output: z.object({
      rewritten: z.string().min(1),
      skipped: z.boolean(),
      model: z.string(),
      usedThreadContext: z.boolean(),
      usedProjectContext: z.boolean(),
    }),
  },
});

// A dictation of 9,500 characters takes Opus 20 seconds. Both models together must answer before app.tsx gives up.
const MODEL_TIMEOUT_MS = 35_000;
const REWRITE_TIMEOUT_MS = 50_000;
const configSchema = z.object({
  autoReframeVoice: z.boolean().catch(true),
  minVoiceWords: z.number().min(0).catch(DEFAULT_MIN_VOICE_WORDS),
  extraRules: z.string().catch(""),
  rewriteModel: z.string().trim().min(1).catch(DEFAULT_MODEL),
  reasoningLevel: z.enum(["low", "medium", "high"]).catch(DEFAULT_REASONING),
});
type Config = z.infer<typeof configSchema>;
const REWRITE_SCHEMA = {
  type: "object",
  properties: { rewritten_prompt: { type: "string" } },
  required: ["rewritten_prompt"],
  additionalProperties: false,
};

// The last list of models Cloudroom gave, kept across reloads, and the selected model when the menu would not show it.
const MODEL_LIST_KEY = "model-list";
const modelListSchema = z.object({
  services: z
    .array(
      z.object({
        id: z.string().min(1),
        displayName: z.string(),
        models: z.array(z.object({ model: z.string().min(1), displayName: z.string() })),
      }),
    )
    .min(1),
  kept: z.string().min(1).nullable(),
});
const MODEL_LIST_REFRESH_MS = 60 * 60_000;
const MODEL_LIST_RETRY_MS = 60_000;

interface ProjectCacheEntry {
  expiresAt: number;
  projectName: string | null;
  projectSummary: string | null;
}

export default async function voicePromptPlugin(room: RoomPluginApi) {
  // Cloudroom takes a menu's entries only while the plugin loads. Until a list is known, the model is a text field.
  const modelList = modelListSchema.safeParse(await room.storage.kv.get(MODEL_LIST_KEY)).data ?? null;
  const menu = modelList && modelOptions(modelList.services, modelList.kept);
  const rewriteModel = {
    label: "Rewrite model",
    description: `Light, cheap models come first. If the model fails, ${BACKUP_MODEL} takes over. Models on Antigravity also receive your global rules (~/.gemini/AGENTS.md), so a vague dictation can pick up words from another project.`,
    default: DEFAULT_MODEL,
  };

  const settings = room.settings.define({
    autoReframeVoice: {
      type: "boolean",
      label: "Auto-reframe Voice Mode transcripts",
      description:
        "Automatically reframe & sharpen transcripts from Cloudroom Voice Mode, using the messages of the thread you dictate in.",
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
    rewriteModel: menu
      ? {
          ...rewriteModel,
          type: "select",
          options: menu.map((option) => option.value),
          experimental_optionLabels: Object.fromEntries(menu.map((option) => [option.value, option.label])),
        }
      : { ...rewriteModel, type: "string" },
    reasoningLevel: {
      type: "select",
      label: "Reasoning level",
      description: "Reasoning level of the rewrite model. Low is fastest.",
      options: ["low", "medium", "high"],
      experimental_optionLabels: { low: "Low", medium: "Medium", high: "High" },
      default: DEFAULT_REASONING,
    },
  });

  // A service that cannot list its models right now keeps the ones it had.
  async function listServices(signal: AbortSignal): Promise<ServiceModels[]> {
    const { aiServices } = await room.sdk.system.config({ signal });
    const services = await Promise.all(
      aiServices.services
        .filter((service) => service.kinds.includes("inference"))
        .map(async ({ id, displayName }) => {
          const answer = await room.sdk.providers.models({ providerId: id, signal }).catch(() => null);
          const models = (answer?.models ?? [])
            .filter((entry) => entry.model !== "")
            .map((entry) => ({ model: entry.model, displayName: entry.displayName }));
          const known = modelList?.services.find((service) => service.id === id)?.models ?? [];
          return { id, displayName, models: models.length > 0 ? models : known };
        }),
    );
    return services.filter((service) => service.models.length > 0);
  }

  let rewritesInProgress = 0;

  // Returns whether the menu is up to date. When it is not, the plugin stores the new list and reloads itself.
  async function refreshModelList(signal: AbortSignal): Promise<boolean> {
    const services = await listServices(signal);
    if (services.length === 0) return false;
    const stored = (await settings.get()).rewriteModel;
    const named = stored.trim() || DEFAULT_MODEL;
    const found = findModel(named, rankModels(services));
    // Cloudroom only stores what the current menu shows, so a model that is new in this list waits for the reload.
    const selected = found !== null && (menu ?? [{ value: found }]).some(({ value }) => value === found) ? found : named;
    // A reload cuts the rewrites in progress, so it waits for them.
    if (signal.aborted || rewritesInProgress > 0) return false;
    if (selected !== stored) await settings.experimental_set({ rewriteModel: selected });
    const isShown = modelOptions(services, null).some(({ value }) => value === selected);
    const next = modelListSchema.parse({ services, kept: isShown ? null : selected });
    if (JSON.stringify(modelOptions(next.services, next.kept)) !== JSON.stringify(menu)) {
      await room.storage.kv.set(MODEL_LIST_KEY, next);
      // Not awaited: the reload waits for this service to stop.
      void room.sdk.plugins.reload({ pluginId: room.pluginId }).catch((err) => room.log.warn(`reload failed: ${String(err)}`));
    }
    return true;
  }

  room.background.service("model-list", {
    async start(signal) {
      while (!signal.aborted) {
        const listed = await refreshModelList(signal).catch((err) => {
          room.log.warn(`could not list the models: ${String(err)}`);
          return false;
        });
        await sleep(listed ? MODEL_LIST_REFRESH_MS : MODEL_LIST_RETRY_MS, undefined, { signal, ref: false }).catch(() => {});
      }
    },
  });

  const projectCache = new Map<string, ProjectCacheEntry>();

  async function gatherThreadContext(threadId: string): Promise<{
    threadTitle: string | null;
    threadContext: string | null;
    threadProjectId: string | null;
  }> {
    const [thread, timeline] = await Promise.all([
      room.sdk.threads.get({ threadId }).catch(() => null),
      room.sdk.threads.timeline({ threadId, segmentLimit: "6" }).catch(() => null),
    ]);
    const messages = (timeline?.rows ?? []).filter((row) => row.kind === "conversation");
    return {
      threadTitle: thread?.title ?? null,
      threadContext: formatThreadContext(messages),
      threadProjectId: thread?.projectId ?? null,
    };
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

  async function gatherProjectContext(projectId: string | null): Promise<{
    projectName: string | null;
    projectSummary: string | null;
  }> {
    if (!projectId) return { projectName: null, projectSummary: null };
    const now = Date.now();
    const cached = projectCache.get(projectId);
    if (cached && cached.expiresAt > now) {
      return { projectName: cached.projectName, projectSummary: cached.projectSummary };
    }

    const project = await room.sdk.projects.get({ projectId }).catch(() => null);
    if (!project || project.kind === "personal") {
      return { projectName: null, projectSummary: null };
    }
    const projectName = project.name ?? null;
    const localRoot = await resolveLocalProjectRoot(project.sources);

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

  // One stateless completion per rewrite. Unlike an agent thread, it gets no tools, history, memory or instructions of
  // the user, all of which describe their other threads and projects.
  async function rewrite(prompt: string, model: string, reasoningEffort: Config["reasoningLevel"]) {
    const deadline = Date.now() + REWRITE_TIMEOUT_MS;
    let lastError: unknown;
    for (const candidate of new Set([model, BACKUP_MODEL])) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const answer = await room.experimental_aiServices.complete({
          prompt,
          outputSchema: REWRITE_SCHEMA,
          model: candidate,
          reasoningEffort,
          timeoutMs: Math.min(MODEL_TIMEOUT_MS, remainingMs),
        });
        const rewritten = typeof answer.rewritten_prompt === "string" ? answer.rewritten_prompt.trim() : "";
        if (!rewritten) throw new Error("The model returned an empty rewrite.");
        return { rewritten, model: candidate };
      } catch (err) {
        lastError = err;
        room.log.warn(`rewrite with ${candidate} failed: ${String(err)}`);
      }
    }
    throw lastError;
  }

  async function reframe({ text, source, projectId, threadId }: z.infer<typeof rpcContract.reframe.input>) {
    const cfg = configSchema.parse(await settings.get());

    // Enforce voice settings server-side too (avoids frontend cold-load settings races).
    if (source === "voice" && (!cfg.autoReframeVoice || !shouldAutoReframeVoice(text, cfg.minVoiceWords))) {
      return {
        rewritten: text.trim(),
        skipped: true,
        model: "none",
        usedThreadContext: false,
        usedProjectContext: false,
      };
    }

    // A thread's own project is authoritative. The client's project counts only when there is no thread yet.
    const thread = threadId ? await gatherThreadContext(threadId) : null;
    const project = await gatherProjectContext(thread ? thread.threadProjectId : (projectId ?? null));

    const result = await rewrite(
      buildReframePrompt({
        rawText: text,
        source,
        projectName: project.projectName,
        projectSummary: project.projectSummary,
        threadTitle: thread?.threadTitle ?? null,
        threadContext: thread?.threadContext ?? null,
        extraRules: cfg.extraRules,
      }),
      cfg.rewriteModel,
      cfg.reasoningLevel,
    );
    return {
      ...result,
      skipped: false,
      usedThreadContext: Boolean(thread?.threadContext),
      usedProjectContext: Boolean(project.projectName),
    };
  }

  room.rpc.register(rpcContract, {
    async reframe(input) {
      rewritesInProgress += 1;
      try {
        return await reframe(input);
      } finally {
        rewritesInProgress -= 1;
      }
    },
  });

  room.log.info("loaded");
}
