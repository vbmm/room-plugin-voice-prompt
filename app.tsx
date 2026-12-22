import "./app.css";
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  definePluginApp,
  useComposer,
  useSettings,
  type PluginComposerApi,
} from "@cloudroom-dev/plugin-sdk/app";
import {
  DEFAULT_MIN_VOICE_WORDS,
  VOICE_FRESHNESS_MS,
  type ComposerSnapshotLike,
  type DomComposerCandidate,
  type VoiceTargetContext,
  applyReframedText,
  draftContainsTranscript,
  extractCloudTranscribeChunkKey,
  extractVoiceJobId,
  extractVoiceRecordingKey,
  extractVoiceTranscript,
  isVoiceJobCreationUrl,
  isVoiceTranscriptionUrl,
  resolveVoiceTargetContext,
  shouldAutoReframeVoice,
} from "./lib";

interface VoiceRewriteRecord {
  id: number;
  composerKey: string | null;
  rawText: string;
  rewrittenText: string;
  at: number;
}

interface ComposerMeta extends ComposerSnapshotLike {
  mounts: Set<symbol>;
}

interface BoundVoiceContext {
  context: VoiceTargetContext;
  createdAt: number;
}

interface ComposerReframeState {
  status: "idle" | "reframing" | "reframed" | "error";
  source: "voice" | "text" | null;
  originalDraft: { text: string; mentions: PluginComposerApi["draft"]["mentions"] } | null;
  error: string | null;
  errorAt: number;
  runId: number;
  requestId: string | null;
  abortController: AbortController | null;
}

const IDLE_STATE: ComposerReframeState = {
  status: "idle",
  source: null,
  originalDraft: null,
  error: null,
  errorAt: 0,
  runId: 0,
  requestId: null,
  abortController: null,
};

const VOICE_RPC_TIMEOUT_MS = 55_000;
const VOICE_ERROR_STICKY_MS = 10_000;
const VOICE_BINDING_TTL_MS = 15 * 60_000;
const VOICE_BINDING_MAX_ENTRIES = 64;

let activeSeq = 0;
const composerMetaByKey = new Map<string, ComposerMeta>();
let settingsSnapshot: { loaded: boolean; autoReframeVoice: boolean; minVoiceWords: number } = {
  loaded: false,
  autoReframeVoice: true,
  minVoiceWords: DEFAULT_MIN_VOICE_WORDS,
};

function registerComposerMeta(
  token: symbol,
  key: string,
  projectId: string | null,
  threadId: string | null,
): void {
  const prev = composerMetaByKey.get(key);
  const mounts = prev?.mounts ?? new Set<symbol>();
  mounts.add(token);
  composerMetaByKey.set(key, {
    key,
    projectId,
    threadId,
    lastActiveSeq: prev?.lastActiveSeq ?? 0,
    mounts,
  });
}

function touchComposerMeta(key: string, projectId: string | null, threadId: string | null): void {
  const prev = composerMetaByKey.get(key);
  if (!prev) return;
  composerMetaByKey.set(key, {
    key,
    projectId,
    threadId,
    lastActiveSeq: ++activeSeq,
    mounts: prev.mounts,
  });
}

function unregisterComposerMeta(token: symbol, key: string): void {
  const prev = composerMetaByKey.get(key);
  if (!prev) return;
  prev.mounts.delete(token);
  if (prev.mounts.size === 0) {
    composerMetaByKey.delete(key);
  }
}

function fallbackThreadIdFromLocation(): string | null {
  try {
    const match = window.location.pathname.match(/\/threads\/(thr_[a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function readDomComposerCandidates(): DomComposerCandidate[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return [];
  }
  const activeEl = document.activeElement ?? null;
  const nodes = Array.from(document.querySelectorAll("[data-promptbox]"));
  const candidates: DomComposerCandidate[] = [];
  for (const node of nodes) {
    const el = node as Element;
    const rawKey = typeof el.getAttribute === "function" ? el.getAttribute("data-composer-key") : null;
    const composerKey = rawKey && rawKey.trim() ? rawKey.trim() : null;
    const hasThreadAttr = typeof el.hasAttribute === "function" && el.hasAttribute("data-composer-thread");
    const rawThread = typeof el.getAttribute === "function" ? el.getAttribute("data-composer-thread") : null;
    const domThreadId = rawThread && rawThread.trim() ? rawThread.trim() : null;
    const voiceActive = typeof el.hasAttribute === "function" && el.hasAttribute("data-promptbox-voice-active");
    const transcribing =
      voiceActive &&
      typeof el.querySelector === "function" &&
      el.querySelector('[aria-label="Cancel transcription"], [aria-label="Transcribing voice input"]') !== null;
    const hasFocus = activeEl !== null && typeof el.contains === "function" && el.contains(activeEl);
    const pane = typeof el.closest === "function" ? el.closest("[data-split-pane-id]") : null;
    const inFocusedPane =
      pane !== null && typeof pane.getAttribute === "function" && pane.getAttribute("data-focused") === "true";

    candidates.push({
      composerKey,
      hasThreadAttr,
      domThreadId,
      voiceActive,
      transcribing,
      hasFocus,
      inFocusedPane,
    });
  }
  return candidates;
}

function resolveFocusedVoiceContext(activeJobComposerKeys?: ReadonlySet<string>): VoiceTargetContext {
  return resolveVoiceTargetContext({
    domCandidates: readDomComposerCandidates(),
    mountedByKey: composerMetaByKey,
    activeJobComposerKeys,
    urlThreadId: fallbackThreadIdFromLocation(),
  });
}

let nextVoiceId = 1;
const voiceRewritesByComposer = new Map<string, VoiceRewriteRecord>();
let unscopedVoiceRewrite: VoiceRewriteRecord | null = null;
const voiceListeners = new Set<() => void>();

function emitVoiceRewrite(composerKey: string | null, rawText: string, rewrittenText: string): void {
  const now = Date.now();
  const record: VoiceRewriteRecord = { id: nextVoiceId++, composerKey, rawText, rewrittenText, at: now };
  if (composerKey) {
    voiceRewritesByComposer.set(composerKey, record);
    if (voiceRewritesByComposer.size > 32) {
      for (const [k, v] of voiceRewritesByComposer) {
        if (now - v.at > VOICE_FRESHNESS_MS * 2) voiceRewritesByComposer.delete(k);
      }
    }
  } else {
    unscopedVoiceRewrite = record;
  }
  voiceListeners.forEach((fn) => fn());
}

const subscribeVoice = (listener: () => void) => {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
};

function getVoiceRewriteForComposer(key: string): VoiceRewriteRecord | null {
  return voiceRewritesByComposer.get(key) ?? unscopedVoiceRewrite;
}

let nextRunId = 1;
const composerStates = new Map<string, ComposerReframeState>();
const stateListeners = new Set<() => void>();

function getComposerState(key: string): ComposerReframeState {
  return composerStates.get(key) ?? IDLE_STATE;
}

function setComposerState(key: string, next: ComposerReframeState): void {
  if (next.status === "idle") {
    composerStates.delete(key);
  } else {
    composerStates.set(key, next);
  }
  stateListeners.forEach((fn) => fn());
}

const subscribeState = (listener: () => void) => {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
};

function useComposerReframeState(key: string): ComposerReframeState {
  return useSyncExternalStore(
    subscribeState,
    () => getComposerState(key),
    () => IDLE_STATE,
  );
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const raw = init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
  return raw.toUpperCase();
}

function extractFormClientId(init?: RequestInit): string | null {
  if (typeof FormData !== "undefined" && init?.body instanceof FormData) {
    const raw = init.body.get("clientId");
    return typeof raw === "string" ? raw : null;
  }
  return null;
}

function extractCloudTranscribeFinalizeKey(init?: RequestInit): string | null {
  if (typeof init?.body !== "string") return null;
  try {
    const parsed = JSON.parse(init.body) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.action !== "transcribe" || typeof rec.key !== "string") return null;
    const key = rec.key.trim();
    return key || null;
  } catch {
    return null;
  }
}

function setBoundedBinding(map: Map<string, BoundVoiceContext>, key: string, context: VoiceTargetContext): void {
  const now = Date.now();
  map.set(key, { context, createdAt: now });
  if (map.size > VOICE_BINDING_MAX_ENTRIES) {
    for (const [k, entry] of map) {
      if (now - entry.createdAt > VOICE_BINDING_TTL_MS || map.size > VOICE_BINDING_MAX_ENTRIES) {
        map.delete(k);
      }
    }
  }
}

function getBoundedBinding(map: Map<string, BoundVoiceContext>, key: string, consume: boolean): VoiceTargetContext | null {
  const entry = map.get(key);
  if (!entry) return null;
  const expired = Date.now() - entry.createdAt > VOICE_BINDING_TTL_MS;
  if (consume || expired) {
    map.delete(key);
  }
  return expired ? null : entry.context;
}

function makeRequestId(): string {
  return `vp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Set from the content script's context, so the RPC path follows the id Cloudroom installed the plugin under.
let pluginId = "voice-prompt";

async function callPluginRpc<T>(method: string, input: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | { ok: true; result: T }
    | { ok: false; error?: { message?: string } }
    | { error?: string | { message?: string }; message?: string }
    | T
    | null;

  if (typeof body === "object" && body !== null && "ok" in body) {
    const env = body as { ok: boolean; result?: T; error?: { message?: string } };
    if (!env.ok) {
      throw new Error(env.error?.message ?? `RPC ${method} failed (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(`RPC ${method} failed (${res.status})`);
    }
    return env.result as T;
  }
  if (!res.ok || !body) {
    const errObj = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
    const msg =
      typeof errObj?.message === "string"
        ? errObj.message
        : typeof errObj?.error === "string"
          ? errObj.error
          : typeof (errObj?.error as { message?: unknown } | undefined)?.message === "string"
            ? ((errObj?.error as { message: string }).message)
            : `RPC ${method} failed (${res.status})`;
    throw new Error(msg);
  }
  return body as T;
}

interface ReframeRpcResult {
  rewritten: string;
  skipped: boolean;
  providerId: string;
  model: string;
  warmHit: boolean;
}

// The thread and project this composer writes to. A thread composer leaves the project to the
// server, which reads it from the thread; a new-thread composer has no thread yet, even when a
// thread is open in another pane.
function resolveComposerContext(composer: PluginComposerApi): { projectId: string | null; threadId: string | null } {
  const scope = composer.scope as PluginComposerApi["scope"] | undefined;
  switch (scope?.kind) {
    case "thread":
    case "queued-message":
      return { projectId: null, threadId: scope.threadId };
    case "side-chat":
      return { projectId: scope.projectId, threadId: scope.childThreadId ?? scope.parentThreadId };
    case "new-thread":
      return { projectId: scope.projectId ?? composer.selection?.projectId ?? null, threadId: null };
    default:
      return { projectId: composer.selection?.projectId ?? null, threadId: fallbackThreadIdFromLocation() };
  }
}

// Single unified reframe flow shared by the action button, Send menu, and + menu.
async function executeComposerReframe(params: {
  composer: PluginComposerApi;
  source: "voice" | "text";
  autoSend: boolean;
  projectId: string | null;
  threadId: string | null;
}): Promise<void> {
  const { composer, source, autoSend, projectId, threadId } = params;
  const rawText = composer.text.trim();
  if (!rawText) return;

  if (getComposerState(composer.key).status === "reframing") return;

  const runId = nextRunId++;
  const requestId = makeRequestId();
  const abortController = new AbortController();
  const snapshot = { text: composer.draft.text, mentions: composer.draft.mentions };

  setComposerState(composer.key, {
    status: "reframing",
    source,
    originalDraft: snapshot,
    error: null,
    errorAt: 0,
    runId,
    requestId,
    abortController,
  });

  composer.setInputLock(true);
  composer.setTextEffect({ className: "vp-text-reframing" });

  try {
    const result = await callPluginRpc<ReframeRpcResult>(
      "reframe",
      { text: rawText, source, projectId, threadId, requestId },
      abortController.signal,
    );

    if (getComposerState(composer.key).runId !== runId) return;

    composer.setTextEffect(null);
    composer.setInputLock(false);

    if (!result.skipped) {
      composer.replace((current) => applyReframedText(current, result.rewritten));
    }

    if (autoSend) {
      // Keep the run's state until the submit lands, so a failed submit still shows Undo to raw.
      setComposerState(composer.key, {
        status: "reframed",
        source,
        originalDraft: snapshot,
        error: null,
        errorAt: 0,
        runId,
        requestId: null,
        abortController: null,
      });
      try {
        await composer.submit({ experimental_data: { reframed: !result.skipped, source } });
      } catch (submitErr) {
        // Cloudroom shows its own submit error; the rewrite and Undo to raw stay in place.
        console.warn("[voice-prompt] submit after reframe failed:", submitErr);
        return;
      }
      if (getComposerState(composer.key).runId === runId) setComposerState(composer.key, IDLE_STATE);
    } else {
      setComposerState(composer.key, {
        status: "reframed",
        source,
        originalDraft: snapshot,
        error: null,
        errorAt: 0,
        runId,
        requestId: null,
        abortController: null,
      });
      composer.focus();
    }
  } catch (err) {
    if (getComposerState(composer.key).runId !== runId) return;
    composer.setTextEffect(null);
    composer.setInputLock(false);
    const msg = err instanceof Error ? err.message : String(err);
    setComposerState(composer.key, {
      status: "error",
      source,
      originalDraft: snapshot,
      error: msg.slice(0, 140),
      errorAt: Date.now(),
      runId,
      requestId: null,
      abortController: null,
    });
  }
}

function cancelReframe(composer: PluginComposerApi): void {
  const state = getComposerState(composer.key);
  state.abortController?.abort();
  if (state.requestId) {
    void callPluginRpc("cancel", { requestId: state.requestId }).catch(() => undefined);
  }
  composer.setTextEffect(null);
  composer.setInputLock(false);
  setComposerState(composer.key, IDLE_STATE);
  composer.focus();
}

function undoReframe(composer: PluginComposerApi): void {
  const state = getComposerState(composer.key);
  if (state.originalDraft) {
    try {
      composer.replace({
        text: state.originalDraft.text,
        mentions: state.originalDraft.mentions,
      });
    } catch {
      // Ignore if composer closed.
    }
  }
  setComposerState(composer.key, IDLE_STATE);
  composer.focus();
}

function PromptSparkleIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 7.5L13.15 10.85L16.5 12L13.15 13.15L12 16.5L10.85 13.15L7.5 12L10.85 10.85Z"
        fill="currentColor"
      />
    </svg>
  );
}

function useRegisterComposerMeta(composerKey: string, projectId: string | null, threadId: string | null): void {
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("composer-slot");
  }
  useEffect(() => {
    const token = tokenRef.current!;
    registerComposerMeta(token, composerKey, projectId, threadId);
    return () => unregisterComposerMeta(token, composerKey);
  }, [composerKey, projectId, threadId]);
}

function ReframeActionButton() {
  const composer = useComposer();
  const state = useComposerReframeState(composer.key);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  const { projectId, threadId } = resolveComposerContext(composer);
  useRegisterComposerMeta(composer.key, projectId, threadId);

  useEffect(() => {
    const el = btnRef.current;
    const container = el?.closest("[data-promptbox], form, [data-app-composer]") ?? el?.parentElement;
    if (!container) return;
    const onActive = () => touchComposerMeta(composer.key, projectId, threadId);
    container.addEventListener("focusin", onActive, true);
    container.addEventListener("pointerdown", onActive, true);
    return () => {
      container.removeEventListener("focusin", onActive, true);
      container.removeEventListener("pointerdown", onActive, true);
    };
  }, [composer.key, projectId, threadId]);

  const isBusy = state.status === "reframing";
  const disabled = !composer.text.trim() || composer.isSubmitting || isBusy;

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (disabled) return;
    touchComposerMeta(composer.key, projectId, threadId);
    void executeComposerReframe({
      composer,
      source: "text",
      autoSend: !e.shiftKey,
      projectId,
      threadId,
    });
  };

  return (
    <button
      ref={btnRef}
      type="button"
      className="vp-action-btn"
      data-busy={isBusy ? "true" : "false"}
      disabled={disabled}
      onClick={handleClick}
      aria-label="Reframe + Sharpen and send"
      title="Reframe + Sharpen & Send via helper agent (Shift+Click: preview without sending)"
    >
      <PromptSparkleIcon className="vp-action-icon" />
    </button>
  );
}

function VoicePromptBanner() {
  const composer = useComposer();
  const { values, isLoading } = useSettings();
  const voiceRewrite = useSyncExternalStore(
    subscribeVoice,
    () => getVoiceRewriteForComposer(composer.key),
    () => null,
  );
  const state = useComposerReframeState(composer.key);
  const handledVoiceId = useRef<number>(0);

  const { projectId, threadId } = resolveComposerContext(composer);
  useRegisterComposerMeta(composer.key, projectId, threadId);

  useEffect(() => {
    if (isLoading) return;
    settingsSnapshot = {
      loaded: true,
      autoReframeVoice: values?.autoReframeVoice !== false,
      minVoiceWords:
        typeof values?.minVoiceWords === "number" && Number.isFinite(values.minVoiceWords)
          ? Math.max(0, Math.floor(values.minVoiceWords))
          : DEFAULT_MIN_VOICE_WORDS,
    };
  }, [isLoading, values?.autoReframeVoice, values?.minVoiceWords]);

  useEffect(() => {
    return composer.onSubmitted(() => {
      const cur = getComposerState(composer.key);
      // Keep a fresh voice error banner briefly visible even if Voice Mode auto-sent the raw transcript.
      if (cur.status === "error" && cur.source === "voice" && Date.now() - cur.errorAt < VOICE_ERROR_STICKY_MS) {
        return;
      }
      setComposerState(composer.key, IDLE_STATE);
    });
  }, [composer]);

  useEffect(() => {
    if (composer.isEmpty && state.status !== "reframing") {
      if (state.status === "error" && state.source === "voice" && Date.now() - state.errorAt < VOICE_ERROR_STICKY_MS) {
        return;
      }
      setComposerState(composer.key, IDLE_STATE);
    }
  }, [composer.isEmpty, composer.key, state.status, state.source, state.errorAt]);

  useEffect(() => {
    if (state.status !== "error" || state.source !== "voice") return;
    const remaining = Math.max(500, VOICE_ERROR_STICKY_MS - (Date.now() - state.errorAt));
    const timer = window.setTimeout(() => {
      const cur = getComposerState(composer.key);
      if (cur.status === "error" && cur.runId === state.runId) {
        setComposerState(composer.key, IDLE_STATE);
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [composer.key, state.status, state.source, state.errorAt, state.runId]);

  useEffect(() => {
    if (!voiceRewrite) return;
    if (voiceRewrite.id === handledVoiceId.current) return;
    if (Date.now() - voiceRewrite.at > VOICE_FRESHNESS_MS) return;
    if (!draftContainsTranscript(composer.text, voiceRewrite.rewrittenText)) return;

    handledVoiceId.current = voiceRewrite.id;
    setComposerState(composer.key, {
      status: "reframed",
      source: "voice",
      originalDraft: { text: voiceRewrite.rawText, mentions: [] },
      error: null,
      errorAt: 0,
      runId: nextRunId++,
      requestId: null,
      abortController: null,
    });
  }, [voiceRewrite, composer.key, composer.text]);

  if (state.status === "idle") return null;

  if (state.status === "reframing") {
    return (
      <div className="vp-banner" data-tone="busy">
        <span className="vp-dot vp-dot-pulse" aria-hidden="true" />
        <span className="vp-label">
          {state.source === "voice"
            ? "Voice → Reframing & sharpening with helper agent…"
            : "Reframing & sharpening with helper agent…"}
        </span>
        <button type="button" className="vp-btn" onClick={() => cancelReframe(composer)}>
          Cancel
        </button>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="vp-banner" data-tone="error">
        <span className="vp-dot" aria-hidden="true" />
        <span className="vp-label">Reframe failed ({state.error ?? "helper error"}) — raw prompt kept</span>
        <button type="button" className="vp-btn" onClick={() => setComposerState(composer.key, IDLE_STATE)}>
          Dismiss
        </button>
      </div>
    );
  }

  return (
    <div className="vp-banner" data-tone="done">
      <span className="vp-dot" aria-hidden="true" />
      <span className="vp-label">
        {state.source === "voice" ? "Reframed from voice — press Enter to send" : "Reframed — press Enter to send"}
      </span>
      <button type="button" className="vp-btn" onClick={() => undoReframe(composer)}>
        Undo to raw
      </button>
    </div>
  );
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "voice-fetch-watcher",
    mount({ signal, pluginId: id }) {
      pluginId = id;
      const originalFetch = window.fetch;
      const voiceContextByJobId = new Map<string, BoundVoiceContext>();
      const voiceContextByChunkKey = new Map<string, BoundVoiceContext>();
      const voiceContextByRecordingKey = new Map<string, BoundVoiceContext>();

      const activeJobComposerKeys = (): Set<string> => {
        const keys = new Set<string>();
        const now = Date.now();
        for (const [k, entry] of voiceContextByJobId) {
          if (now - entry.createdAt > VOICE_BINDING_TTL_MS) {
            voiceContextByJobId.delete(k);
          } else if (entry.context.composerKey) {
            keys.add(entry.context.composerKey);
          }
        }
        return keys;
      };

      const reframeVoiceResponse = async (
        response: Response,
        options: {
          capturedContext: VoiceTargetContext | null;
          jobId: string | null;
          isJobCreation: boolean;
        },
      ): Promise<Response> => {
        if (!response.ok) {
          return response;
        }
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType && !contentType.includes("json")) {
          return response;
        }

        let payload: unknown;
        try {
          payload = await response.clone().json();
        } catch {
          return response;
        }

        if (payload && typeof payload === "object") {
          const rec = payload as Record<string, unknown>;
          if (options.isJobCreation && typeof rec.id === "string" && rec.id.trim() && rec.status !== "completed") {
            if (options.capturedContext) {
              setBoundedBinding(voiceContextByJobId, rec.id.trim(), options.capturedContext);
            }
            return response;
          }
          if (options.jobId && rec.status === "failed") {
            voiceContextByJobId.delete(options.jobId);
            return response;
          }
        }

        if (settingsSnapshot.loaded && !settingsSnapshot.autoReframeVoice) {
          if (options.jobId) voiceContextByJobId.delete(options.jobId);
          return response;
        }

        const transcript = extractVoiceTranscript(payload);
        if (!transcript) {
          return response;
        }

        const boundContext = options.jobId ? getBoundedBinding(voiceContextByJobId, options.jobId, true) : null;
        const { composerKey, projectId, threadId } =
          boundContext ?? options.capturedContext ?? resolveFocusedVoiceContext();

        if (settingsSnapshot.loaded && !shouldAutoReframeVoice(transcript, settingsSnapshot.minVoiceWords)) {
          return response;
        }

        const requestId = makeRequestId();
        const runId = nextRunId++;
        // Decouple reframe timeout from Cloudroom's per-poll fetch AbortSignal so short poll timeouts never cancel reframing.
        const controller = new AbortController();
        let timedOut = false;
        const timeoutId = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
          void callPluginRpc("cancel", { requestId }).catch(() => undefined);
        }, VOICE_RPC_TIMEOUT_MS);

        if (composerKey) {
          setComposerState(composerKey, {
            status: "reframing",
            source: "voice",
            originalDraft: { text: transcript, mentions: [] },
            error: null,
            errorAt: 0,
            runId,
            requestId,
            abortController: controller,
          });
        }

        try {
          const result = await callPluginRpc<ReframeRpcResult>(
            "reframe",
            { text: transcript, source: "voice", projectId, threadId, requestId },
            controller.signal,
          );

          if (composerKey && getComposerState(composerKey).runId === runId) {
            setComposerState(composerKey, IDLE_STATE);
          }

          if (result.skipped || !result.rewritten.trim()) {
            return response;
          }

          emitVoiceRewrite(composerKey, transcript, result.rewritten);

          const nextPayload = {
            ...(payload as Record<string, unknown>),
            text: result.rewritten,
          };
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          headers.set("content-type", "application/json");
          return new Response(JSON.stringify(nextPayload), {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        } catch (err) {
          const msg = timedOut
            ? `no rewrite after ${VOICE_RPC_TIMEOUT_MS / 1000} seconds`
            : err instanceof Error
              ? err.message
              : String(err);
          const wasCancelled = controller.signal.aborted && composerKey !== null && getComposerState(composerKey).runId !== runId;
          if (!wasCancelled) {
            console.warn("[voice-prompt] voice reframe failed, falling back to raw transcript:", err);
            if (composerKey && getComposerState(composerKey).runId === runId) {
              setComposerState(composerKey, {
                status: "error",
                source: "voice",
                originalDraft: { text: transcript, mentions: [] },
                error: msg.slice(0, 140),
                errorAt: Date.now(),
                runId,
                requestId: null,
                abortController: null,
              });
            }
          }
          return response;
        } finally {
          window.clearTimeout(timeoutId);
        }
      };

      // Non-voice requests go straight through. After unmount this wrapper only passes requests on,
      // even when another script wrapped fetch on top of it and restore() cannot unhook it.
      const wrappedFetch: typeof window.fetch = (input, init) => {
        const url = requestUrl(input);
        if (signal.aborted) return originalFetch(input, init);

        const chunkKey = extractCloudTranscribeChunkKey(url);
        if (chunkKey) {
          if (!voiceContextByChunkKey.has(chunkKey)) {
            setBoundedBinding(voiceContextByChunkKey, chunkKey, resolveFocusedVoiceContext(activeJobComposerKeys()));
          }
          return originalFetch(input, init);
        }

        if (!isVoiceTranscriptionUrl(url)) return originalFetch(input, init);

        const method = requestMethod(input, init);
        const jobId = extractVoiceJobId(url);
        const isJobCreation = method === "POST" && isVoiceJobCreationUrl(url);

        let capturedContext: VoiceTargetContext | null = null;
        if (method === "POST") {
          const recordingKey = extractVoiceRecordingKey(extractFormClientId(init));
          const finalizeChunkKey = extractCloudTranscribeFinalizeKey(init);
          if (finalizeChunkKey) {
            capturedContext = getBoundedBinding(voiceContextByChunkKey, finalizeChunkKey, true);
          } else if (recordingKey) {
            capturedContext = getBoundedBinding(voiceContextByRecordingKey, recordingKey, false);
          }
          if (!capturedContext) {
            capturedContext = resolveFocusedVoiceContext(activeJobComposerKeys());
          }
          if (recordingKey) {
            setBoundedBinding(voiceContextByRecordingKey, recordingKey, capturedContext);
          }
        }

        return originalFetch(input, init).then((response) =>
          reframeVoiceResponse(response, { capturedContext, jobId, isJobCreation }),
        );
      };

      window.fetch = wrappedFetch;

      const restore = () => {
        voiceContextByJobId.clear();
        voiceContextByChunkKey.clear();
        voiceContextByRecordingKey.clear();
        if (window.fetch === wrappedFetch) {
          window.fetch = originalFetch;
        }
      };

      signal.addEventListener("abort", restore, { once: true });
      return restore;
    },
  });

  app.composer.customize({
    id: "voice-prompt",
    actions: [{ id: "reframe-send-action", component: ReframeActionButton }],
    banners: [{ id: "voice-prompt-banner", chrome: "bare", component: VoicePromptBanner }],
    sendMenu: [
      {
        id: "reframe-and-send",
        label: "Reframe + Sharpen & Send",
        description: "Rewrites prompt in a separate helper agent before sending",
        disabled: (c) => !c.text.trim() || c.isSubmitting || getComposerState(c.key).status === "reframing",
        run: ({ composer }) => {
          const { projectId, threadId } = resolveComposerContext(composer);
          return executeComposerReframe({ composer, source: "text", autoSend: true, projectId, threadId });
        },
      },
    ],
    plusMenu: [
      {
        id: "reframe-preview",
        label: "Reframe + Sharpen draft (preview)",
        description: "Rewrites prompt in the composer without sending yet",
        disabled: (c) => !c.text.trim() || c.isSubmitting || getComposerState(c.key).status === "reframing",
        run: ({ composer }) => {
          const { projectId, threadId } = resolveComposerContext(composer);
          return executeComposerReframe({ composer, source: "text", autoSend: false, projectId, threadId });
        },
      },
    ],
  });
});
