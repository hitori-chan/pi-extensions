# @hitori-chan/pi-settings

Shared library for the @hitori-chan pi packages, installed with them. Not a pi package itself.

- `readSection(key, ctx?)`: one key of `settings.json` as on disk, with a trusted project's `.pi/settings.json` merged over it.
- `updateSettings(mutate)`, `setSetting(key, field, value)`: change the global `settings.json` under pi's lock.
- `CONFIG_EVENT`, `ConfigSection`, `ConfigItem`: the [`/config`](https://www.npmjs.com/package/@hitori-chan/pi-config) protocol. `/config` emits `CONFIG_EVENT` on `pi.events` with a collector; call it with your section.
