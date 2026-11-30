# @hitori-chan/pi-config

`/config`: one menu for the settings of the installed [pi-goal](https://www.npmjs.com/package/@hitori-chan/pi-goal), [pi-tasks](https://www.npmjs.com/package/@hitori-chan/pi-tasks) and [pi-autocompact](https://www.npmjs.com/package/@hitori-chan/pi-autocompact), saved in pi's `settings.json`.

```bash
pi install npm:@hitori-chan/pi-config
```

```text
 Config  ~/.pi/agent/settings.json

→ Goal · Evaluator model         session model
  Goal · Evaluator thinking      session
  Goal · Stall limit             3
  Goal · Check-ins               30m
  Background tasks · Agent rows  on
  Auto-compact · Enabled         on
```

Other extensions can add their own section; see [pi-settings](https://www.npmjs.com/package/@hitori-chan/pi-settings).
