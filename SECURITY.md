# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in public issues. Use GitHub's
"Report a vulnerability" (private security advisory) on this repository, or contact the maintainer at hello@vexlari.tech.
Include steps to reproduce and the version or commit. We aim to acknowledge reports within 7 days.

## Supported versions

Only the latest released version receives security fixes while the project is pre-1.0.

## Threat model and safe operation

cron-agents runs jobs written by the person operating it. Job files are trusted configuration:
anyone who can edit `jobs/*.yaml` or `cron-agents.config.yaml` can make the process send HTTP requests,
read environment variables through templates and, if enabled, run allowlisted programs. Protect those files
like you protect the code you deploy.

### Built-in safeguards

- **No code evaluation.** Templates and conditions use a small interpreter: no `eval`/`Function`, no method calls,
  no access to `__proto__`, `prototype` or `constructor`. JSONPath filters use jsonpath-plus's `safe` evaluator.
- **Web UI** binds to `127.0.0.1` by default and refuses non-loopback binds unless `web.auth` is set.
  Requests with an unexpected `Host` header get `421` (DNS-rebinding defence). "Run now" is POST-only and needs
  a per-process CSRF token (or an `X-Cron-Agents: 1` header for scripts); cross-origin `Origin` headers and
  `Sec-Fetch-Site: cross-site` are refused. Pages are served with a strict CSP and contain no JavaScript.
- **Secrets** are read from environment variables. They are never stored in the database or logs; credentials
  embedded in URLs and Slack/Discord webhook paths are redacted from logs and stored outputs.
- **HTTP steps** only allow `http:`/`https:` URLs and cap response size (`maxBytes`, 5 MB default).
- **Email** subjects are stripped of newlines; recipients are validated.

### Shell steps are risky

`shell` steps are disabled unless `shell.enabled: true`. Even then:

- Only commands listed in `shell.allow` (exact match) can run, via `execFile` without a shell, so templated
  arguments cannot inject shell syntax.
- But an allowlisted program can still do anything its arguments allow. Do not allowlist interpreters
  (`sh`, `bash`, `python`, `node`), `env`, `xargs`, `find -exec`, package managers or anything that executes
  its arguments. Avoid passing fetched or LLM-generated text into arguments.
- Child processes get a minimal environment (PATH, HOME, LANG); API keys are not passed through.

### Things cron-agents does not protect against

- **Server-side request forgery from job files**: http steps can reach internal addresses. That is a feature for
  self-hosting; do not let untrusted people write job files.
- **Prompt injection**: fetched pages and feeds are untrusted text that ends up in prompts. Treat LLM output as
  untrusted too, especially before sending it anywhere or using it in conditions.
- **Data at rest**: the SQLite history is not encrypted. Restrict file permissions on the data directory.
- Templates are not redacted: `{{ env.SECRET }}` in a message will be sent and stored.
