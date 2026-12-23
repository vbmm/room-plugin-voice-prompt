Speak your request, and Voice Prompt turns the transcript into a prompt the coding agent understands on the first try.

## What you get

- Voice Mode transcripts are rewritten automatically before they reach the composer. A banner shows progress and offers **Undo to raw**.
- Short replies such as "yes" or "looks good", and messages that start with a `/command`, are sent unchanged.
- A sparkle button next to **Send** rewrites a typed draft and sends it. Shift-click it to preview the rewrite first.
- If the rewrite fails, your original text stays in the composer. A voice rewrite gives up after 55 seconds.

## How it works

A model receives your words, the latest messages of the thread you are in, and a short summary of its project: up to 20 file names and excerpts of `AGENTS.md` or `README.md` and `package.json`. Dot files such as `.env` are skipped.

Threads never mix. Every rewrite is a separate request with no tools and no history. On Claude Code it gets none of your global instructions. On Antigravity it still receives them, but is told not to use them. A recording keeps the thread it was started in, even if you switch threads or retry it later.

## Requirements

Claude Code, signed in. Rewrites use Claude Opus 5.5, with Claude Haiku 5.5 as the backup, and count against your own plan. You can pick another model from a menu in the plugin settings, light ones first.
