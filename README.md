# Voice Prompt for Cloudroom

Voice Prompt rewrites what you dictate in Cloudroom into a clear prompt for the coding agent. A model gets the transcript, the recent messages of that thread, and a short summary of its project, and nothing else. The rewrite lands in the composer before you send it.

For typed prompts, it adds a sparkle button next to **Send** that rewrites the draft and sends it.

## What it does

- **Voice Mode transcripts.** When Cloudroom finishes a transcription, the plugin rewrites it before the text reaches the composer. A banner shows the progress and offers **Undo to raw**. Words that Cloudroom shows live stay on screen while you talk. When you stop, the recording is transcribed again and that text is rewritten.
- **Short replies stay raw.** Voice transcripts under 5 words ("yes", "looks good") and messages that start with a `/command` or `!command` go through unchanged.
- **Typed prompts.** Click the sparkle button next to **Send** to rewrite and send. Shift-click it, or use **Reframe + Sharpen draft (preview)** in the **+** menu, to rewrite without sending. The **Send** menu has **Reframe + Sharpen & Send**.
- **Failure keeps your text.** If the rewrite fails, your original words stay in the composer and a banner says why. A rewrite gives up after 55 seconds.

## Requirements

- Cloudroom 208 or later.
- Claude Code, signed in. The plugin rewrites with Claude Opus 5.5 and falls back to Claude Haiku 5.5. To use another model or service, see [Settings](#settings).

## Install

From the Cloudroom plugin catalog:

```sh
room-cli plugin install voice-prompt
```

From GitHub:

```sh
room-cli plugin install https://github.com/vbmm/room-plugin-voice-prompt
```

To stay on a release line, install from a version range. `room-cli plugin update` then moves you to later `0.8.x` releases:

```sh
room-cli plugin install 'git:https://github.com/vbmm/room-plugin-voice-prompt.git@^0.8.0'
```

The repository ships the built `dist/` folder, so neither install runs npm.

## Settings

Open them in **Settings > Plugins > Voice Prompt**, or use `room-cli plugin config voice-prompt`.

| Key | Default | Meaning |
| --- | --- | --- |
| `autoReframeVoice` | `true` | Rewrite Voice Mode transcripts automatically. |
| `minVoiceWords` | `5` | Shorter transcripts are sent raw. `0` rewrites every transcript. |
| `extraRules` | empty | Extra instructions for the rewriter, one per line. |
| `rewriteModel` | `claude-code/claude-opus-5-5` | Model that rewrites. A menu of the models Cloudroom lists. |
| `reasoningLevel` | `low` | `low`, `medium`, or `high`. Low is fastest. |

### The model menu

The menu lists the models of every Cloudroom service that can rewrite, such as Claude Code, Codex, and Antigravity. Light, cheap families come first (Haiku, Helium), then Sonnet and Neon, then Opus and Carbon, then Fable. Each entry ends with its weight, from `light` to `very heavy`, based on the published price per token. A family the plugin does not know has no weight and sits in the middle.

Only the newest version of each model is shown, plus the default and the model you selected. Two kinds of entries are left out because a rewrite gains nothing from them: the 1M-context variants and the Antigravity orchestrators.

The plugin asks Cloudroom for the list when it loads and every hour. When the list changes, the plugin reloads itself to update the menu.

- A name you typed in an earlier version, such as `Helium`, moves to its menu entry when it fits exactly one.
- A saved model stays selected and stays in use, even when a newer version comes out. When Cloudroom no longer lists it, the menu marks it "not listed now".
- A service that cannot list its models keeps the ones it had. With no list at all, the setting stays a text field that takes `<service>/<model>`.

If the model fails, the plugin tries `claude-code/claude-haiku-5-5` once with the same prompt.

Models on Antigravity also receive your global rules (`~/.gemini/AGENTS.md`), because Cloudroom does not turn them off there. The prompt tells the model not to use them, but a vague dictation can still pick up a word from another project. Models on Claude Code do not receive yours.

Versions up to 0.6.0 rewrote with an agent thread. Their `routingMode`, `providerId`, and `model` settings no longer do anything: use `rewriteModel`.

Example, to use the cheaper model all the time:

```sh
room-cli plugin config voice-prompt set rewriteModel claude-code/claude-haiku-5-5
```

## What the model sees

- Your raw prompt.
- The title and the latest messages of the thread you are writing in: 8,000 characters at most, from the last 6 turns. A long message keeps its start and its end.
- For a project thread, the project name, up to 20 of its file names, and short excerpts of `AGENTS.md` (or `README.md`) and `package.json`. For a project on this machine, it reads `pyproject.toml` when there is no `package.json`.
- Your `extraRules`.

The plugin skips dot files such as `.env`, lock files, and binary assets.

### Threads never mix

Every rewrite is one stateless request through Cloudroom's `experimental_aiServices.complete`. No agent thread is started, so the model has no tools, no history of earlier rewrites, and no MCP servers. On Claude Code it also gets none of your global instructions or memory. Those describe your other projects, and a vague dictation would be filled in from them. For Antigravity, see [The model menu](#the-model-menu).

A voice transcript belongs to the thread its recording was started in, even if you switch threads, retry it later, or reload the page. The plugin reads that thread from Cloudroom's own recording store. When the store does not say, the rewrite gets no thread context. The plugin never guesses from the focused composer, the address bar, or another recording. **Undo to raw** shows up only in the thread the recording belongs to.

The request uses your own account with that service, so it counts against your plan.

## How it works

- `app.tsx` wraps `window.fetch` to catch Cloudroom's voice transcription responses (`/api/v1/system/voice-transcription` and `/__cloud/transcribe`). It calls the plugin's `reframe` RPC and replaces the `text` field before the composer reads it. It also adds the composer button, menus, and banner.
- When Cloudroom transcribes live, it delivers that text without a request the plugin could rewrite. So `app.tsx` also wraps `WebSocket.prototype.send`: when a live dictation ends, it closes the ElevenLabs socket instead of asking for the final text. Cloudroom then transcribes the recording as it does without live words. With `autoReframeVoice` off, the live text is used as is.
- `voice-recordings.ts` reads which draft a recording belongs to from Cloudroom's `cloudroom-voice` IndexedDB database.
- `server.ts` gathers the context and asks the model.
- `models.ts` orders the model menu.
- `lib.ts` holds the prompt and the pure logic.

The voice part depends on Cloudroom internals. If an update renames the transcription endpoints or changes how live dictation ends, voice rewriting stops and your transcripts pass through unchanged. If it changes the recording store, voice rewrites lose their thread context. The typed-prompt button keeps working.

## Develop

```sh
npm install
room-cli plugin build  # writes dist/
npm run check          # typecheck, unit tests, and tests of the built dist/ files
room-cli plugin install .
room-cli plugin logs voice-prompt
```

Call the RPC without the UI:

```sh
echo '{"text":"add a dark mode toggle to settings","source":"text"}' > /tmp/in.json
room-cli plugin rpc call voice-prompt reframe --input-file /tmp/in.json --json
```

## License

[MIT](LICENSE)
