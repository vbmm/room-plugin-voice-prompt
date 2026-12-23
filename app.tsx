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
  endsLiveVoice,
  extractVoiceJobId,
  extractVoiceTranscript,
  isLiveVoiceUrl,
  isVoiceJobCreationUrl,
  isVoiceTranscriptionUrl,
  parseRecordingId,
  shouldAutoReframeVoice,
  type VoiceDraft,
} from "./lib";
import { readVoiceDraft } from "./voice-recordings";

interface VoiceRewriteRecord {
  id: number;
  draft: VoiceDraft | null;
  rawText: string;
  rewrittenText: string;
  at: number;
}

interface ComposerContext {
  projectId: string | null;
  threadId: string | null;
}

interface MountedComposer extends ComposerContext {
  key: string;
  kind: PluginComposerApi["scope"]["kind"];
}

// Where a voice transcript will land. All null when Cloudroom does not say which draft the recording belongs to.
interface VoiceTarget extends ComposerContext {
  draft: VoiceDraft | null;
  composerKey: string | null;
}

interface ComposerReframeState {
  status: "idle" | "reframing" | "reframed" | "error";
  source: "voice" | "text" | null;
  originalDraft: { text: string; mentions: PluginComposerApi["draft"]["mentions"] } | null;
  error: string | null;
  errorAt: number;
  runId: number;
  abortController: AbortController | null;
}

const IDLE_STATE: ComposerReframeState = {
  status: "idle",
  source: null,
  originalDraft: null,
  error: null,
  errorAt: 0,
  runId: 0,
  abortController: null,
};

const RPC_TIMEOUT_MS = 55_000;
const VOICE_ERROR_STICKY_MS = 10_000;

const mountedComposers = new Map<symbol, MountedComposer>();
let settingsSnapshot: { loaded: boolean; autoReframeVoice: boolean; minVoiceWords: number } = {
  loaded: false,
  autoReframeVoice: true,
  minVoiceWords: DEFAULT_MIN_VOICE_WORDS,
};

const UNKNOWN_TARGET: VoiceTarget = { draft: null, composerKey: null, projectId: null, threadId: null };

function writesTo(composer: Pick<MountedComposer, "kind" | "threadId">, draft: VoiceDraft): boolean {
  return draft.kind === "thread"
    ? composer.kind === "thread" && composer.threadId === draft.threadId
    : composer.kind === "new-thread";
}

async function resolveVoiceTarget(recordingId: number | null): Promise<VoiceTarget> {
  const draft = recordingId === null ? null : await readVoiceDraft(recordingId);
  if (!draft) return UNKNOWN_TARGET;
  const composers = [...mountedComposers.values()].filter((composer) => writesTo(composer, draft));
  const composerKey = composers[0]?.key ?? null;
  if (draft.kind === "thread") return { draft, composerKey, projectId: null, threadId: draft.threadId };
  const projectIds = new Set(composers.map((composer) => composer.projectId));
  return { draft, composerKey, projectId: projectIds.size === 1 ? composers[0].projectId : null, threadId: null };
}

let nextVoiceId = 1;
let voiceRewrites: VoiceRewriteRecord[] = [];
const voiceListeners = new Set<() => void>();

function emitVoiceRewrite(draft: VoiceDraft | null, rawText: string, rewrittenText: string): void {
  const now = Date.now();
  voiceRewrites = voiceRewrites.filter((record) => now - record.at <= VOICE_FRESHNESS_MS);
  voiceRewrites.push({ id: nextVoiceId++, draft, rawText, rewrittenText, at: now });
  voiceListeners.forEach((fn) => fn());
}

const subscribeVoice = (listener: () => void) => {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
};

// The newest rewrite that landed in this composer. One made for another draft never counts, even when the texts match:
// its Undo would bring that other draft's words here.
function findVoiceRewrite(
  composer: Pick<MountedComposer, "kind" | "threadId">,
  text: string,
): VoiceRewriteRecord | null {
  const landed = voiceRewrites.filter(
    ({ draft, rewrittenText }) => (!draft || writesTo(composer, draft)) && draftContainsTranscript(text, rewrittenText),
  );
  return landed.at(-1) ?? null;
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

function requestRecordingId(init?: RequestInit): number | null {
  return init?.body instanceof FormData ? parseRecordingId(init.body.get("clientId")) : null;
}

// Set from the content script's context, so the RPC path follows the id Cloudroom installed the plugin under.
let pluginId = "voice-prompt";

async function callPluginRpc<T>(method: string, input: unknown, signal: AbortSignal): Promise<T> {
  const res = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]),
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
}

// The thread and project this composer writes to. A thread composer leaves the project to the server, which reads it
// from the thread. A composer of an unknown kind gets no context: the open thread may not be the one it writes to.
function resolveComposerContext(composer: PluginComposerApi): ComposerContext {
  const { scope } = composer;
  switch (scope.kind) {
    case "thread":
    case "queued-message":
      return { projectId: null, threadId: scope.threadId };
    case "side-chat":
      return { projectId: null, threadId: scope.childThreadId ?? scope.parentThreadId };
    case "new-thread":
      return { projectId: scope.projectId ?? composer.selection?.projectId ?? null, threadId: null };
    default:
      return { projectId: null, threadId: null };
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
  const abortController = new AbortController();
  const snapshot = { text: composer.draft.text, mentions: composer.draft.mentions };

  setComposerState(composer.key, {
    status: "reframing",
    source,
    originalDraft: snapshot,
    error: null,
    errorAt: 0,
    runId,
    abortController,
  });

  composer.setInputLock(true);
  composer.setTextEffect({ className: "vp-text-reframing" });

  try {
    const result = await callPluginRpc<ReframeRpcResult>(
      "reframe",
      { text: rawText, source, projectId, threadId },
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
      abortController: null,
    });
  }
}

function cancelReframe(composer: PluginComposerApi): void {
  const state = getComposerState(composer.key);
  state.abortController?.abort();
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

  const { projectId, threadId } = resolveComposerContext(composer);

  const isBusy = state.status === "reframing";
  const disabled = !composer.text.trim() || composer.isSubmitting || isBusy;

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (disabled) return;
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
      type="button"
      className="vp-action-btn"
      data-busy={isBusy ? "true" : "false"}
      disabled={disabled}
      onClick={handleClick}
      aria-label="Reframe + Sharpen and send"
      title="Reframe + Sharpen & Send (Shift+Click: preview without sending)"
    >
      <PromptSparkleIcon className="vp-action-icon" />
    </button>
  );
}

function VoicePromptBanner() {
  const composer = useComposer();
  const { values, isLoading } = useSettings();
  const { projectId, threadId } = resolveComposerContext(composer);
  const { kind } = composer.scope;
  const voiceRewrite = useSyncExternalStore(
    subscribeVoice,
    () => findVoiceRewrite({ kind, threadId }, composer.text),
    () => null,
  );
  const state = useComposerReframeState(composer.key);
  const handledVoiceId = useRef<number>(0);

  useEffect(() => {
    const mount = Symbol(composer.key);
    mountedComposers.set(mount, { key: composer.key, kind, projectId, threadId });
    return () => void mountedComposers.delete(mount);
  }, [composer.key, kind, projectId, threadId]);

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

  // The composer empties when the prompt is sent or cleared. A fresh voice error stays visible for a while, because
  // Voice Mode may have sent the raw transcript on its own.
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

    handledVoiceId.current = voiceRewrite.id;
    setComposerState(composer.key, {
      status: "reframed",
      source: "voice",
      originalDraft: { text: voiceRewrite.rawText, mentions: [] },
      error: null,
      errorAt: 0,
      runId: nextRunId++,
      abortController: null,
    });
  }, [voiceRewrite, composer.key]);

  if (state.status === "idle") return null;

  if (state.status === "reframing") {
    return (
      <div className="vp-banner" data-tone="busy">
        <span className="vp-dot vp-dot-pulse" aria-hidden="true" />
        <span className="vp-label">
          {state.source === "voice"
            ? "Voice → Reframing & sharpening…"
            : "Reframing & sharpening…"}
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
        <span className="vp-label">Reframe failed ({state.error ?? "unknown error"}) — raw prompt kept</span>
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
      const voiceTargetByJobId = new Map<string, Promise<VoiceTarget>>();

      const reframeVoiceResponse = async (
        response: Response,
        options: {
          target: Promise<VoiceTarget> | null;
          jobId: string | null;
          isJobCreation: boolean;
          recordingSignal: AbortSignal | null;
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
            if (options.target) voiceTargetByJobId.set(rec.id.trim(), options.target);
            return response;
          }
          if (options.jobId && rec.status === "failed") {
            voiceTargetByJobId.delete(options.jobId);
            return response;
          }
        }

        if (settingsSnapshot.loaded && !settingsSnapshot.autoReframeVoice) {
          if (options.jobId) voiceTargetByJobId.delete(options.jobId);
          return response;
        }

        const transcript = extractVoiceTranscript(payload);
        if (!transcript) {
          return response;
        }

        const bound = options.jobId ? voiceTargetByJobId.get(options.jobId) : options.target;
        if (options.jobId) voiceTargetByJobId.delete(options.jobId);
        if (settingsSnapshot.loaded && !shouldAutoReframeVoice(transcript, settingsSnapshot.minVoiceWords)) {
          return response;
        }

        const { draft, composerKey, projectId, threadId } = bound ? await bound : UNKNOWN_TARGET;
        const runId = nextRunId++;
        const isCurrentRun = () => composerKey !== null && getComposerState(composerKey).runId === runId;
        // Cloudroom aborts a recording's requests when the user deletes the recording.
        const controller = new AbortController();
        const cancelled = options.recordingSignal
          ? AbortSignal.any([controller.signal, options.recordingSignal])
          : controller.signal;

        if (composerKey) {
          setComposerState(composerKey, {
            status: "reframing",
            source: "voice",
            originalDraft: { text: transcript, mentions: [] },
            error: null,
            errorAt: 0,
            runId,
            abortController: controller,
          });
        }

        try {
          const result = await callPluginRpc<ReframeRpcResult>(
            "reframe",
            { text: transcript, source: "voice", projectId, threadId },
            cancelled,
          );

          if (composerKey && isCurrentRun()) {
            setComposerState(composerKey, IDLE_STATE);
          }

          if (result.skipped || !result.rewritten.trim()) {
            return response;
          }

          emitVoiceRewrite(draft, transcript, result.rewritten);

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
          if (cancelled.aborted) {
            if (composerKey && isCurrentRun()) setComposerState(composerKey, IDLE_STATE);
            return response;
          }
          console.warn("[voice-prompt] voice reframe failed, falling back to raw transcript:", err);
          if (composerKey && isCurrentRun()) {
            const msg = err instanceof Error ? err.message : String(err);
            setComposerState(composerKey, {
              status: "error",
              source: "voice",
              originalDraft: { text: transcript, mentions: [] },
              error: msg.slice(0, 140),
              errorAt: Date.now(),
              runId,
              abortController: null,
            });
          }
          return response;
        }
      };

      // Non-voice requests go straight through. After unmount this wrapper only passes requests on,
      // even when another script wrapped fetch on top of it and restore() cannot unhook it.
      const wrappedFetch: typeof window.fetch = (input, init) => {
        const url = requestUrl(input);
        if (signal.aborted || !isVoiceTranscriptionUrl(url)) return originalFetch(input, init);

        const isPost = requestMethod(input, init) === "POST";
        // Looked up while the audio is still in Cloudroom's store: it goes once the text is delivered.
        const target = isPost ? resolveVoiceTarget(requestRecordingId(init)) : null;
        const jobId = extractVoiceJobId(url);
        const isJobCreation = isPost && isVoiceJobCreationUrl(url);
        return originalFetch(input, init).then((response) =>
          reframeVoiceResponse(response, { target, jobId, isJobCreation, recordingSignal: init?.signal ?? null }),
        );
      };

      window.fetch = wrappedFetch;

      // While the author talks, Cloudroom shows the words over a socket. If it stays up to the end, that text is
      // delivered with no request to rewrite. Hanging up in place of the last message makes Cloudroom transcribe the
      // recording, which goes through wrappedFetch.
      const originalSend = WebSocket.prototype.send;
      const wrappedSend: typeof originalSend = function (this: WebSocket, data) {
        const rewrites = !signal.aborted && (!settingsSnapshot.loaded || settingsSnapshot.autoReframeVoice);
        if (rewrites && isLiveVoiceUrl(this.url) && endsLiveVoice(data)) this.close();
        else originalSend.call(this, data);
      };

      WebSocket.prototype.send = wrappedSend;

      const restore = () => {
        voiceTargetByJobId.clear();
        if (WebSocket.prototype.send === wrappedSend) {
          WebSocket.prototype.send = originalSend;
        }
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
        description: "Rewrites the prompt before sending",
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
