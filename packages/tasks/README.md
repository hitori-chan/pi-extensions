# @hitori-chan/pi-tasks

Background tasks for pi. Servers, builds and subagents keep running while the agent works, and report back when they end.

```bash
pi install npm:@hitori-chan/pi-tasks
```

## Tools

- `bash` with `run_in_background: true`. A foreground command still running at its timeout (2 min by default, up to 10) moves to the background, and so does one you press Ctrl+B on.
- `monitor` runs a command and sends each line it prints to the agent as an event.
- `agent` runs a subagent, a separate `pi` process with its own context, in the foreground or background. `resume` continues a finished one.
- `task_stop` stops a task.

`/tasks` lists tasks with the selected one's latest output line; Enter shows its output, `x` stops it. The footer counts background commands and monitors, and lists subagents under its status line with what each is doing; `"tasks": { "panel": false }` or [`/config`](https://www.npmjs.com/package/@hitori-chan/pi-config) counts them instead.

A subagent's tokens and cost go into the session's totals, so pi's footer and `/session` count them.

Tasks belong to the session: quitting, `/new` and `/reload` stop them.

## Named agents

Markdown files in `~/.pi/agent/agents/` or a trusted project's `.pi/agents/`. The body is appended to the subagent's system prompt; `tools`, `model` and `thinking` are optional.

```markdown
---
name: scout
description: Finds where things are, fast
tools: read, grep, find, ls
model: llama-cpp/qwen3.8-27b
thinking: low
---

Search, don't edit. Reply with file paths and line numbers.
```
