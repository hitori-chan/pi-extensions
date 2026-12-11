# Changelog

## [0.4.1]

- A subagent's usage in the session's totals is what its own `/session` counts: its compactions and what its tools report (in `/session`'s `Tools/summaries` row), and usage its extensions record, not only its replies.

## [0.4.0]

- Needs pi 1.8.0.
- Subagents' usage goes into the session's totals with `pi.appendUsage()`, by the model that served it: pi's footer cost, session stats and `/session` count background agents too, and an agent still running when the session ends.
- Agent rows under the footer show what each agent is doing, and why one failed; agents show their cost when the model has prices.
- `/tasks` shows the selected task's outcome and latest output line, and scrolls a list longer than the screen.
- `x` in `/tasks` works when the terminal sends keys as escape sequences (Kitty keyboard protocol, xterm `modifyOtherKeys`).
- Commands run under Git Bash on Windows, which takes the command in an environment variable since pi 1.8.0.

## [0.3.0]

- `/tasks` lists running tasks first, foreground agents too; Enter shows a task's output, which follows until scrolled up.

## [0.2.0]

- The footer counts background commands and monitors on its status line and lists subagents under it, in place of the panel below the editor. `/tasks` lists only tasks; `/config`'s "Live panel" is now "Agent rows".

## [0.1.0]

- Background `bash`, `monitor`, `agent` subagents, a live panel below the editor, and `/tasks`.
