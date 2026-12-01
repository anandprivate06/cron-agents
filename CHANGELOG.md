# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-01

### Added

- YAML job files with cron (5/6-field, IANA timezone) or interval schedules, timeout, retries with fixed or exponential backoff, concurrency policy (`skip`, `queue`, `replace`) and `enabled` flag.
- Step types: `http`, `llm` (OpenAI-compatible, Anthropic, offline mock), `extract` (JSONPath, CSS selector on HTML/XML, regex), `condition`, `notify` (stdout, Slack, Discord, generic webhook, email via optional nodemailer) and `shell` (disabled by default, exact-match allowlist, no shell).
- Sandboxed expression language and `{{ }}` templates with access to previous step outputs, `vars`, `env` and the previous run (`last`).
- Runner with per-attempt and per-step timeouts, cancellation and SQLite run history (status, logs, outputs, duration, tokens, cost when known).
- Scheduler daemon with hot reload of job files and clean shutdown.
- CLI: `start`, `run`, `list`, `history`, `validate`.
- Server-rendered web UI (job list, next runs, history, logs, outputs, "Run now") on 127.0.0.1 with optional basic auth, Host-header allowlist, Origin and CSRF checks.
- Five recipes: website change watcher, RSS digest, price-drop alert, GitHub issues digest, uptime check with LLM incident note.
