# Changelog

## [Unreleased]

### Fixed

- `/refresh` no longer reopens a subagent's session in place of the main one. Subagents stopped overwriting the
  terminal's session label, and a label or pane already on a subagent session resolves back to its main session.
- `/refresh` skips terminals on other Herdr machines instead of checking their process IDs locally.

## [0.1.0] - 2026-11-12

### Added

- `/refresh` slash command for Pi inside Herdr panes (`/refresh`, `/refresh current`, `/refresh dry-run`, and
  `/refresh <pane-id>...`).
- Herdr workflow plugin manifest (`herdr-plugin.toml`) with `refresh-all`, `refresh-focused`, and `dry-run` actions.
- Standalone CLI entrypoint (`pi-herdr-refresh`) with staggered restarts, active subagent detection, and automatic
  retry on transient extension startup races.
