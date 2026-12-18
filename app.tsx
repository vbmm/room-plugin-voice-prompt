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
  applyReframedText,
  draftContainsTranscript,
  extractVoiceTranscript,
  isVoiceTranscriptionUrl,
  shouldAutoReframeVoice,
} from "./lib";

interface VoiceRewriteRecord {
  id: number;
  rawText: string;
  rewrittenText: string;
  at: number;
}

interface ComposerMeta {
  key: string;
  projectId: string | null;
  threadId: string | null;
  lastActiveAt: number;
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

// Multi-pane safe registry: tracks each mounted composer's thread/project and last interaction time.
const composerMetaByKey = new Map<string, ComposerMeta>();
let settingsSnapshot: { loaded: boolean; autoReframeVoice: boolean; minVoiceWords: number } = {
  loaded: false,
  autoReframeVoice: true,
  minVoiceWords: DEFAULT_MIN_VOICE_WORDS,
};

function updateComposerMeta(key: string, projectId: string | null, threadId: string | null, touchActive = false): void {
  const prev = composerMetaByKey.get(key);
  composerMetaByKey.set(key, {
    key,
    projectId,
    threadId,
    lastActiveAt: touchActive ? Date.now() : (prev?.lastActiveAt ?? Date.now()),
  });
}

function removeComposerMeta(key: string): void {
  composerMetaByKey.delete(key);
}

function fallbackThreadIdFromLocation(): string | null {
  try {
    const match = window.location.pathname.match(/\/threads\/(thr_[a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function resolveFocusedVoiceContext(): {
  composerKey: string | null;
  projectId: string | null;
  threadId: string | null;
} {
  const urlThreadId = fallbackThreadIdFromLocation();
  let best: ComposerMeta | null = null;
  for (const meta of composerMetaByKey.values()) {
    if (!best || meta.lastActiveAt > best.lastActiveAt) {
      best = meta;
    }
  }
  if (best) {
    return {
      composerKey: best.key,
      projectId: best.projectId,
      threadId: best.threadId,
    };
  }
  return { composerKey: null, projectId: null, threadId: urlThreadId };
}

let nextVoiceId = 1;
let latestVoiceRewrite: VoiceRewriteRecord | null = null;
const voiceListeners = new Set<() => void>();

function emitVoiceRewrite(rawText: string, rewrittenText: string): void {
  latestVoiceRewrite = { id: nextVoiceId++, rawText, rewrittenText, at: Date.now() };
  voiceListeners.forEach((fn) => fn());
}

const subscribeVoice = (listener: () => void) => {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
};
const getLatestVoiceRewrite = () => latestVoiceRewrite;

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

function ReframeActionButton() {
  const composer = useComposer();
  const state = useComposerReframeState(composer.key);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  const { projectId, threadId } = resolveComposerContext(composer);

  useEffect(() => {
    updateComposerMeta(composer.key, projectId, threadId, false);
    return () => removeComposerMeta(composer.key);
  }, [composer.key, projectId, threadId]);

  // Mark this pane active whenever focus enters its nearest composer/form container.
  useEffect(() => {
    const el = btnRef.current;
    const container = el?.closest("form, [data-composer], section, main") ?? el?.parentElement;
    if (!container) return;
    const onFocusIn = () => updateComposerMeta(composer.key, projectId, threadId, true);
    const onPointerDown = () => updateComposerMeta(composer.key, projectId, threadId, true);
    container.addEventListener("focusin", onFocusIn, true);
    container.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      container.removeEventListener("focusin", onFocusIn, true);
      container.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [composer.key, projectId, threadId]);

  const isBusy = state.status === "reframing";
  const disabled = !composer.text.trim() || composer.isSubmitting || isBusy;

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (disabled) return;
    updateComposerMeta(composer.key, projectId, threadId, true);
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
  const voiceRewrite = useSyncExternalStore(subscribeVoice, getLatestVoiceRewrite, getLatestVoiceRewrite);
  const state = useComposerReframeState(composer.key);
  const handledVoiceId = useRef<number>(0);

  const { projectId, threadId } = resolveComposerContext(composer);

  useEffect(() => {
    updateComposerMeta(composer.key, projectId, threadId, false);
  }, [composer.key, projectId, threadId]);

  // Also bump this pane's recency when the user types into it.
  useEffect(() => {
    if (composer.text.length > 0) {
      updateComposerMeta(composer.key, projectId, threadId, true);
    }
  }, [composer.key, composer.text, projectId, threadId]);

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
      const reframeVoiceResponse = async (response: Response): Promise<Response> => {
        if (!response.ok) {
          return response;
        }
        if (settingsSnapshot.loaded && !settingsSnapshot.autoReframeVoice) {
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

        const transcript = extractVoiceTranscript(payload);
        if (!transcript) {
          return response;
        }
        if (settingsSnapshot.loaded && !shouldAutoReframeVoice(transcript, settingsSnapshot.minVoiceWords)) {
          return response;
        }

        const requestId = makeRequestId();
        const runId = nextRunId++;
        const { composerKey, projectId, threadId } = resolveFocusedVoiceContext();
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

          emitVoiceRewrite(transcript, result.rewritten);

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
        if (signal.aborted || !isVoiceTranscriptionUrl(url)) return originalFetch(input, init);
        return originalFetch(input, init).then(reframeVoiceResponse);
      };

      window.fetch = wrappedFetch;

      const restore = () => {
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
