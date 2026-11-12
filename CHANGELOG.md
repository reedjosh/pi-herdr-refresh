# Changelog

## [0.1.0] - 2026-11-12

### Added

- `/refresh` slash command for Pi inside Herdr panes (`/refresh`, `/refresh current`, `/refresh dry-run`, and
  `/refresh <pane-id>...`).
- Herdr workflow plugin manifest (`herdr-plugin.toml`) with `refresh-all`, `refresh-focused`, and `dry-run` actions.
- Standalone CLI entrypoint (`pi-herdr-refresh`) with staggered restarts, active subagent detection, and automatic
  retry on transient extension startup races.
