# Voice Prompt for Cloudroom

Voice Prompt rewrites what you dictate in Cloudroom into a clear prompt for the coding agent. It sends the transcript to a separate, hidden helper agent with the thread's recent messages and the project's context. The rewrite lands in the composer before you send it.

For typed prompts, it adds a sparkle button next to **Send** that rewrites the draft and sends it.

## What it does

- **Voice Mode transcripts.** When Cloudroom finishes a transcription, the plugin rewrites it before the text reaches the composer. A banner shows the progress and offers **Undo to raw**.
- **Short replies stay raw.** Voice transcripts under 5 words ("yes", "looks good") and messages that start with a `/command` or `!command` go through unchanged.
- **Typed prompts.** Click the sparkle button next to **Send** to rewrite and send. Shift-click it, or use **Reframe + Sharpen draft (preview)** in the **+** menu, to rewrite without sending. The **Send** menu has **Reframe + Sharpen & Send**.
- **Failure keeps your text.** If the helper fails, your original words stay in the composer and a banner says why. A voice rewrite gives up after 55 seconds.

## Requirements

- Cloudroom 208 or later.
- A signed-in agent provider for the helper. In **auto** mode the plugin uses Gemini 4 Neon through Antigravity (`acp-antigravity`), then Claude Haiku 5.5 through Claude Code (`claude-code`). It tries only the providers you are signed in to. With another provider, use **fixed** mode (see [Settings](#settings)).
- Cloudroom's Personal project. The helper threads run there, so they never create a worktree in your real projects.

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
| `routingMode` | `auto` | `auto` or `fixed`. |
| `providerId` | `acp-antigravity` | Provider used in fixed mode, as `room-cli provider list` names it. |
| `model` | `gemini-4-neon` | Model used in fixed mode. |
| `reasoningLevel` | `low` | `low`, `medium`, or `high`, for every helper model. Low is fastest. |

In auto mode, the plugin tries only providers whose sign-in state is ready. It reads your usage limits every 30 seconds, puts Haiku first once Gemini reaches 80% of a limit and Claude has not, and skips a provider at 100%. Antigravity's `Weekly · 3P` window counts only for third-party models, so it is ignored for Gemini.

Fixed mode uses `providerId` and `model`, with Haiku (or Gemini, when the fixed provider is Claude Code) as the backup.

Example, to run the helper on Claude Code with Haiku:

```sh
room-cli plugin config voice-prompt set routingMode fixed
room-cli plugin config voice-prompt set providerId claude-code
room-cli plugin config voice-prompt set model claude-haiku-5-5
```

## What the helper sees

The helper agent receives:

- your raw prompt;
- the title and the last 6 messages of the current thread, 1,600 characters at most;
- for a project thread, the project name, up to 20 of its file names, and short excerpts of `AGENTS.md` (or `README.md`) and `package.json`. For a project on this machine, it reads `pyproject.toml` when there is no `package.json`.

The plugin skips dot files such as `.env`, lock files, and binary assets. The helper is told not to use tools or run the task. It is a normal agent thread with your provider's default permissions, so this is an instruction, not a sandbox. It runs on your own provider account, like any other thread, so its usage counts against your plan.

The helper thread is hidden and isolated per target thread. The plugin reuses it for up to 8 rewrites within the same thread, then deletes it. Switching threads, starting a new thread, waiting 10 idle minutes, hitting an error, or unloading the plugin deletes it immediately.

## How it works

- `app.tsx` wraps `window.fetch` to catch Cloudroom's voice transcription responses (`/api/v1/system/voice-transcription` and `/__cloud/transcribe`). It calls the plugin's `reframe` RPC and replaces the `text` field before the composer reads it. It also adds the composer button, menus, and banner.
- `server.ts` gathers the context, picks the helper, spawns or reuses the hidden thread, and extracts the text between `<rewritten_prompt>` tags.
- `lib.ts` holds the pure logic that the tests cover.

Wrapping `fetch` depends on Cloudroom's transcription endpoints. If a Cloudroom update renames them, voice rewriting stops and your transcripts pass through unchanged. The typed-prompt button keeps working.

## Develop

```sh
npm install
room-cli plugin build  # writes dist/
npm run check          # typecheck, unit tests, and app.test.mjs against dist/app.js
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
