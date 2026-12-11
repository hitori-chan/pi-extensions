# Changelog

## [0.3.1]

- The evaluator model list in `/config` shows a model's label, such as `preset` or `hf cache`, as `/model` does since pi 1.9.0.
- `/goal`'s token count includes what tools report on their results, compactions and branch summaries, as pi's footer does.

## [0.3.0]

- Needs pi 1.8.0.
- The evaluator's requests go into the session's totals with `pi.appendUsage()`: pi's footer cost, session stats and `/session` count them.
- `/goal`'s token count includes what subagents used.

## [0.2.0]

- The goal shows at the right end of the footer's status line, as `◎ /goal active (4m)`, and is no longer listed in `/tasks`.

## [0.1.0]

- `/goal <condition>` keeps working until an independent evaluator judges the condition met. The evaluator repeats the agent's own request, so it shares its prompt cache on every provider.
