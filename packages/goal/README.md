# @hitori-chan/pi-goal

`/goal <condition>` keeps the agent working until an independent evaluator model judges the condition met. Each "not met" reason becomes the agent's next instruction.

```bash
pi install npm:@hitori-chan/pi-goal
```

## Usage

```text
/goal <condition>   set the goal and start
/goal               status
/goal clear         remove it
/goal resume        continue after a hold or an interrupt
```

Write one checkable end state and the check that proves it:

```text
/goal `npm test` exits 0, shown in a tool result
```

The evaluator replays the agent's last request with a judge prompt appended, so it reuses the agent's prompt cache. `met` needs tool output; the agent's word doesn't count. Its tokens and cost go into the session's totals, so pi's footer and `/session` count them.

The goal is held after 3 goal-driven turns without tool use, a failed model request, or a failed evaluation. Your next prompt or `/goal resume` continues. With [pi-tasks](https://www.npmjs.com/package/@hitori-chan/pi-tasks), it waits for background tasks instead of judging every turn.

The footer shows `◎ /goal active (4m)` at its right end. `pi -p '/goal …'` blocks until the goal ends and prints the outcome on stderr.

## Settings

Under `"goal"` in `settings.json`, or in [`/config`](https://www.npmjs.com/package/@hitori-chan/pi-config):

| Key              | Default       |                                                              |
| ---------------- | ------------- | ------------------------------------------------------------ |
| `model`          | session model | evaluator `provider/id`; another model gets no cache         |
| `thinking`       | `session`     | evaluator thinking level, `off` to `max`                     |
| `stallTurns`     | `3`           | goal-driven turns without tool use before a hold; `0` is off |
| `checkinMinutes` | `30`          | idle wait on background tasks before a check-in; `0` is off  |
