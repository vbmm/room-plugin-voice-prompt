# Voice Prompt for Cloudroom

Voice Prompt rewrites what you dictate in Cloudroom into a clear prompt for the coding agent. A model gets the transcript, the recent messages of that thread, and a short summary of its project, and nothing else. The rewrite lands in the composer before you send it.

For typed prompts, it adds a sparkle button next to **Send** that rewrites the draft and sends it.

## What it does

- **Voice Mode transcripts.** When Cloudroom finishes a transcription, the plugin rewrites it before the text reaches the composer. A banner shows the progress and offers **Undo to raw**.
- **Short replies stay raw.** Voice transcripts under 5 words ("yes", "looks good") and messages that start with a `/command` or `!command` go through unchanged.
- **Typed prompts.** Click the sparkle button next to **Send** to rewrite and send. Shift-click it, or use **Reframe + Sharpen draft (preview)** in the **+** menu, to rewrite without sending. The **Send** menu has **Reframe + Sharpen & Send**.
- **Failure keeps your text.** If the rewrite fails, your original words stay in the composer and a banner says why. A rewrite gives up after 55 seconds.

## Requirements

- Cloudroom 208 or later.
- Claude Code, signed in. The plugin rewrites with Claude Opus 5.5 and falls back to Claude Haiku 5.5. To use another service, see [Settings](#settings).

## Install

From the Cloudroom plugin catalog:

```sh
room-cli plugin install voice-prompt
```

From GitHub:

```sh
room-cli plugin install https://github.com/vbmm/room-plugin-voice-prompt
```

To stay on a release line, install from a version range. `room-cli plugin update` then moves you to later `0.6.x` releases:

```sh
room-cli plugin install 'git:https://github.com/vbmm/room-plugin-voice-prompt.git@^0.6.0'
```

The repository ships the built `dist/` folder, so neither install runs npm.

## Settings

Open them in **Settings > Plugins > Voice Prompt**, or use `room-cli plugin config voice-prompt`.

| Key | Default | Meaning |
| --- | --- | --- |
| `autoReframeVoice` | `true` | Rewrite Voice Mode transcripts automatically. |
| `minVoiceWords` | `5` | Shorter transcripts are sent raw. `0` rewrites every transcript. |
| `extraRules` | empty | Extra instructions for the rewriter, one per line. |
| `rewriteModel` | `claude-code/claude-opus-5-5` | Model that rewrites, as `<service>/<model>`. |
| `reasoningLevel` | `low` | `low`, `medium`, or `high`. Low is fastest. |

`room-cli settings ai-services` lists the services that can answer. If `rewriteModel` fails, the plugin tries `claude-code/claude-haiku-5-5` once with the same prompt.

Versions up to 0.6.0 rewrote with an agent thread, by default on Gemini through Antigravity. Their `routingMode`, `providerId`, and `model` settings no longer do anything: set `rewriteModel` instead. Antigravity cannot be used here, because it does not offer Cloudroom's stateless completions.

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

Every rewrite is one stateless request through Cloudroom's `experimental_aiServices.complete`. No agent thread is started, so the model has no tools, no history of earlier rewrites, and none of your global instructions, memory, or MCP servers. Those describe your other projects, and a vague dictation would be filled in from them.

A voice transcript belongs to the thread its recording was started in, even if you switch threads, retry it later, or reload the page. The plugin reads that thread from Cloudroom's own recording store. When the store does not say, the rewrite gets no thread context. The plugin never guesses from the focused composer, the address bar, or another recording. **Undo to raw** shows up only in the thread the recording belongs to.

The request uses your own account with that service, so it counts against your plan.

## How it works

- `app.tsx` wraps `window.fetch` to catch Cloudroom's voice transcription responses (`/api/v1/system/voice-transcription` and `/__cloud/transcribe`). It calls the plugin's `reframe` RPC and replaces the `text` field before the composer reads it. It also adds the composer button, menus, and banner.
- `voice-recordings.ts` reads which draft a recording belongs to from Cloudroom's `cloudroom-voice` IndexedDB database.
- `server.ts` gathers the context and asks the model.
- `lib.ts` holds the prompt and the pure logic.

The voice part depends on Cloudroom internals. If an update renames the transcription endpoints, voice rewriting stops and your transcripts pass through unchanged. If it changes the recording store, voice rewrites lose their thread context. The typed-prompt button keeps working.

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
