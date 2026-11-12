# pi-herdr-refresh

Restart idle [Pi](https://github.com/badlogic/pi-mono) sessions across [Herdr](https://herdr.dev) pointed back at their
exact `.jsonl` session files (`pi --session ...`).

When you add models, update `models.json` or `settings.json`, or upgrade extensions/packages, `/reload` refreshes
commands and skills in a single pane, whereas a full process restart picks up updated model registries, CLI flags, and
extension process state across every open session at once.

This repository works as **both** a Pi package (`/refresh` inside Pi) and a Herdr workflow plugin (`herdr plugin`
actions and keybindings).

## Safety guarantees

- **Never interrupts active turns**: Panes with Herdr `agent_status` set to `working` or `blocked` are skipped, and each
  target pane is re-checked right before sending `SIGTERM`.
- **Never orphans background subagents**: Idle parent Pi panes with live `pi-subagents` child processes
  (`subagent-runner-bootstrap` or `workflow-script-process`) are detected via `ps` and skipped.
- **Preserves exact sessions and draft safety**: Sends `SIGTERM` so Pi runs its graceful signal shutdown (without
  submitting draft prompt text), waits for the parent shell prompt, and launches `pi --session '<session-file>'` with a
  leading space so shell history stays clean.
- **Staggered restarts with startup retry**: Restarts at most 3 panes concurrently with staggered launch delays and
  automatically retries if a pane exits early during startup (for example, a transient extension directory race).

## Prerequisites

- [Herdr](https://herdr.dev) `>= 0.9.0` with the Pi integration installed so panes report `agent_status` and
  `agent_session`:
  ```sh
  herdr integration install pi
  ```
- Node.js `>= 22.19.0` (used to run `extensions/herdr-refresh.ts` directly for the background worker and Herdr plugin
  actions).

## Install as a Pi package (`/refresh`)

```sh
pi install git:github.com/reedjosh/pi-herdr-refresh
```

Once installed, run `/refresh` from any Pi pane inside Herdr:

- `/refresh` - Restart all idle Pi panes across Herdr (including the current pane) back onto their current sessions.
- `/refresh current` - Restart only the current Pi pane back onto its session.
- `/refresh dry-run` - Preview how many panes are ready to restart and which panes would be skipped.
- `/refresh w12:p1 w19:p2` - Restart only specific Herdr pane IDs (if idle).

## Install as a Herdr plugin (actions and keybindings)

```sh
herdr plugin install reedjosh/pi-herdr-refresh
```

Invoke actions from the CLI or command palette:

```sh
herdr plugin action invoke dry-run --plugin pi.refresh
herdr plugin action invoke refresh-focused --plugin pi.refresh
herdr plugin action invoke refresh-all --plugin pi.refresh
```

To bind a keyboard shortcut in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+R"
type = "plugin_action"
command = "pi.refresh.refresh-all"
description = "Refresh all idle Pi sessions"
```

Reload Herdr's config to apply keybinding changes immediately:

```sh
herdr server reload-config
```

## License

MIT
