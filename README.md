# pi-extensions

Extensions for [pi](https://github.com/earendil-works/pi).

| Package                                | Description                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------- |
| [pi-goal](packages/goal)               | `/goal <condition>`: work until an evaluator model judges the condition met |
| [pi-tasks](packages/tasks)             | Background `bash`, monitors and subagents, with a live panel and `/tasks`   |
| [pi-autocompact](packages/autocompact) | `/autocompact 200k`: when pi compacts, per model                            |
| [pi-config](packages/config)           | `/config`: one menu for the settings of the above                           |

```bash
pi install npm:@hitori-chan/pi-goal
```

## Development

```bash
npm install
pi install /path/to/pi-extensions   # all packages from source; /reload applies edits
npm run check && npm test
```

Uninstall npm copies first, or they load twice.

## License

[MIT](LICENSE)
