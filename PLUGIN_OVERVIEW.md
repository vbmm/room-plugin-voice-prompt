Speak your request, and Voice Prompt turns the transcript into a prompt the coding agent understands on the first try.

## What you get

- Voice Mode transcripts are rewritten automatically before they reach the composer. A banner shows progress and offers **Undo to raw**.
- Short replies such as "yes" or "looks good", and messages that start with a `/command`, are sent unchanged.
- A sparkle button next to **Send** rewrites a typed draft and sends it. Shift-click it to preview the rewrite first.
- If the rewrite fails, your original text stays in the composer. A voice rewrite gives up after 55 seconds.

## How it works

A hidden helper agent receives your words, the current thread's last few messages, and a short summary of the project: up to 20 file names and excerpts of `AGENTS.md` or `README.md` and `package.json`. Dot files such as `.env` are skipped. The helper is told not to use tools or run the task, and is isolated per target thread (reused for up to 8 rewrites in the same thread, and deleted on thread switch, new-thread prompts, or 10 idle minutes).

## Requirements

The helper uses Gemini 4 Neon through Antigravity, or Claude Haiku 5.5 through Claude Code, and tries only the providers you are signed in to that are under their usage limit. It puts Haiku first when Gemini nears its usage limit. To use another provider, set the routing mode to **Fixed** and name the provider and model in the plugin settings. Helper usage counts against your own provider plan.
