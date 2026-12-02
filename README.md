# cron-agents

**Run small AI jobs on a schedule: YAML pipelines of HTTP, LLM, extract, condition and notify steps, with SQLite run history and a tiny local web UI.**

```yaml
# jobs/price-drop.yaml
schedule: { cron: "0 */6 * * *", timezone: Asia/Kolkata }
steps:
  - { id: page,  type: http,    url: https://shop.example/item/42 }
  - { id: price, type: extract, from: steps.page.body, selector: "[itemprop=price]", attr: content }
  - { id: cheap, type: condition, if: "number(steps.price.value) < 2500" }
  - { id: note,  type: llm,     provider: openai, model: gpt-4o-mini, prompt: "Write a 1-line deal alert for {{ steps.price.value }}" }
  - { type: notify, channel: slack, url: "{{ env.SLACK_WEBHOOK_URL }}", message: "{{ steps.note.text }}" }
```

## Why

Lots of useful automation is "fetch something, look at it, maybe ask a model, tell me". Doing that with
system cron and a pile of scripts means no retries, no history, no idea what it cost and no easy way
to re-run it. Workflow platforms solve this but are heavy to host. cron-agents sits in between:

- **One process, one SQLite file.** No Redis, no queue server, no Docker required.
- **Jobs are reviewable YAML**, validated up front (`cron-agents validate` catches typos in templates and expressions before 3 a.m.).
- **Provider-agnostic LLM steps**: any OpenAI-compatible endpoint (OpenAI, local servers, gateways) and Anthropic. A built-in **mock provider** makes every job runnable offline.
- **Run history with logs, outputs, duration, tokens and cost** (cost only when the provider reports it or you supply your own price table; never guessed).
- **Safe by default**: no `eval` anywhere, shell steps off unless explicitly allowlisted, web UI bound to `127.0.0.1`.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g github:anandprivate06/cron-agents   # not yet on npm; builds on install
# or run from a clone:
git clone https://github.com/anandprivate06/cron-agents.git && cd cron-agents && npm install && npm run build && npm link
```

`better-sqlite3` ships prebuilt binaries for common platforms; elsewhere it needs a C++ toolchain to build.
Email notifications need the optional `nodemailer` package (`npm install nodemailer`).

## 60-second quickstart

```bash
mkdir my-agents && cd my-agents && mkdir jobs
cp "$(npm root -g)/cron-agents/recipes/rss-digest.yaml" jobs/     # or copy from ./recipes in a clone

cron-agents validate                         # check config + jobs
cron-agents run rss-digest --mock-llm        # run once now, offline LLM, logs to stderr
cron-agents history rss-digest               # see the recorded run
cron-agents start --mock-llm                 # scheduler + web UI at http://127.0.0.1:8787
```

Drop `--mock-llm` and set `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (or configure another provider) to use a real model.

## CLI reference

| Command | What it does |
| --- | --- |
| `cron-agents start` | Scheduler daemon plus web UI. Reloads jobs when files in the jobs directory change. `--no-web`, `--host`, `--port`. Ctrl-C cancels running jobs and exits cleanly. |
| `cron-agents run <job\|file.yaml>` | Runs one job once, now, in the foreground. Exit code 0 for `success`/`halted`, 1 otherwise. `--json`, `-q`. |
| `cron-agents list` | Jobs with schedule, next run time and last status. `--json`. |
| `cron-agents history <job>` | Recent runs (`-n 50`). `--run <id>` shows one run with its logs and outputs. `--json`. |
| `cron-agents validate [files..]` | Validates the config and every job file (or the given files). Exit 1 on errors. |

Global options: `-c/--config <file>`, `-j/--jobs <dir>`, `--db <file>`, `--mock-llm`.
Environment: `CRON_AGENTS_LLM_PROVIDER=mock` has the same effect as `--mock-llm`.

## Job file reference

```yaml
name: my-job                # optional; defaults to the file name. [A-Za-z0-9_.-]
description: What it does
enabled: true               # false = never scheduled (still runnable with `run`)
schedule:                   # one of:
  cron: "*/15 * * * *"      #   5- or 6-field cron (croner syntax: ranges, steps, L, W, #, @daily ...)
  timezone: Europe/Berlin   #   IANA zone; default from config (UTC)
# schedule: { every: 5m }   #   fixed interval (>= 1s); first run one interval after start
# schedule: "0 9 * * 1-5"   #   string shorthand = cron in the default timezone
# (no schedule)             #   manual only
timeout: 2m                 # per attempt (default 5m)
retries:                    # or just `retries: 3`
  attempts: 3               # retries after the first attempt (0-20)
  backoff: exponential      # or fixed
  delay: 10s                # first retry delay; exponential doubles it
  maxDelay: 5m
concurrency: skip           # skip | queue | replace (see below)
maxQueue: 10                # for concurrency: queue
vars: { threshold: 50 }     # available as vars.* in templates
steps: [...]
```

Durations accept `500ms`, `30s`, `5m`, `1h30m`, `2d`.

### Concurrency policies

What happens when a job is triggered (by its schedule, "Run now" or the API) while a run is still going:

- `skip` (default): the new trigger is recorded as a `skipped` run.
- `queue`: the trigger waits (as a `queued` run) and starts when the previous run finishes, in order, up to `maxQueue`.
- `replace`: the running run is cancelled (`cancelled`) and the new one starts.

Concurrency is enforced inside one scheduler process. A `cron-agents run` started from another terminal is independent.

### Run statuses

`success`, `halted` (a condition stopped the pipeline: a normal outcome), `failed`, `timeout`, `cancelled`, `skipped`, plus `running`/`queued` while in flight.

### Templates and expressions

Strings in steps may contain `{{ expression }}`. `condition.if` and `extract.from` are bare expressions.
Expressions are a small, sandboxed language (no `eval`, no method calls, no prototype access):

- Scope: `steps.<id>.*` (outputs of earlier steps), `vars.*`, `env.*`, `job.name`, `run.id`, `run.attempt`, `run.trigger`, `run.startedAt`,
  and `last.exists` / `last.steps.<id>.*` (outputs of the previous run that finished `success` or `halted`, handy for change detection).
- Operators: `+ - * / %`, `== != < <= > >=` (numeric strings compare as numbers), `&& || !`, `a ? b : c`, `[1, 2]`, `a.b[0]`, `a["key"]`.
- Functions: `number` (parses `"₹2,299.00"` as 2299), `int`, `string`, `bool`, `len`, `lower`, `upper`, `trim`, `contains`, `startsWith`, `endsWith`,
  `matches(s, regex, flags?)`, `replace`, `split`, `join(list, sep)`, `slice`, `truncate(s, n)`, `first`, `last`, `keys`, `pluck(list, key)`,
  `exists`, `empty`, `default(v, fallback)`, `json(v)`, `fromJson`, `hash` (sha256), `round(v, digits)`, `abs`, `min`, `max`, `sum`,
  `now()` (ms), `date(ms|string?)` (ISO), `percentChange(from, to)`.

A string that is exactly one placeholder keeps its type: `body: "{{ steps.api.json }}"` sends an object, not a string.

### Step types

All steps accept `id` (letters, digits, `_`; referenced as `steps.<id>`), `name`, `timeout` and `continueOnError: true`
(on failure the output becomes `{ error }` and the pipeline continues).

**`http`**: `url`, `method` (GET), `headers`, `query`, `body` (object = JSON), `failOnStatus` (true: non-2xx fails), `maxBytes` (5 MB).
Output: `status`, `ok`, `headers`, `body`, `json` (when parseable), `url`. Headers that render to `""` are dropped (handy for optional tokens).

**`llm`**: `prompt`, `system`, `provider`, `model`, `maxTokens` (1024), `temperature`, `json: true` (parse the reply as JSON into `.json`),
`mock: { response: "..." }` (what the mock provider returns). Output: `text`, `json`, `model`, `provider`, `usage`.

**`extract`**: `from` (expression) and exactly one of `jsonpath`, `selector` (CSS) or `regex` (+ `group`).
`all: true` returns every match; `attr` picks `text` (default), `html`, `outerHtml` or an attribute; `format: xml` for RSS/Atom
(keeps `<link>` content, unwraps CDATA); `required: true` fails when nothing matches. Output: `value`, `found`.

**`condition`**: `if` (expression), `onFalse: stop` (default, run ends as `halted`) or `fail`, `message`.

**`notify`**: `channel`: `stdout` | `slack` | `discord` | `webhook` | `email`; `message`, `title`.
`slack`/`discord`/`webhook` need `url` (use `"{{ env.SLACK_WEBHOOK_URL }}"`; never commit webhook URLs). `webhook` also takes `method`, `headers`, `body`.
`email` takes `to` and `subject` and needs `smtp` in the config plus `nodemailer`.

**`shell`** (risky, off by default): `command` (literal, must be in `shell.allow`), `args` (templated), `cwd`, `maxOutputBytes`.
Runs with `execFile` (no shell), a minimal environment (PATH, HOME, LANG; API keys are not passed). Output: `stdout`, `stderr`, `exitCode`.
See [SECURITY.md](SECURITY.md) before enabling.

## Configuration

`cron-agents.config.yaml` in the working directory (or `--config`). Everything is optional; see
[`cron-agents.config.example.yaml`](cron-agents.config.example.yaml) for every key. Highlights:

- `llm.providers`: add any OpenAI-compatible endpoint with `type: openai`, `baseUrl`, `apiKeyEnv` (or `null`), `defaultModel`.
- `llm.pricing`: your own per-model prices (USD per 1M tokens) with required `source` and `as_of`. Prices change; cron-agents ships no prices.
- `web.auth`: basic auth (`username` + `passwordEnv`). Required to bind to anything other than loopback.
- `shell.enabled` / `shell.allow`.
- `history.keep`: runs kept per job (200).

## Web UI

`cron-agents start` serves a server-rendered UI on `http://127.0.0.1:8787`: job list with next run times and last status,
per-job history, run pages with step table, logs and outputs (auto-refresh while running), and a **Run now** button.
Small JSON endpoints: `GET /api/jobs`, `GET /api/runs/:id`, `GET /healthz`; `POST /jobs/:name/run` with header `X-Cron-Agents: 1` triggers a run from scripts.

Protections: loopback bind by default; non-loopback binds refuse to start without `web.auth`; Host-header allowlist
(DNS-rebinding defence; add proxy hostnames to `web.allowedHosts`); Origin check, CSRF token and POST-only for "Run now";
strict CSP, no JavaScript.

## Recipes

Five ready-to-copy jobs in [`recipes/`](recipes). Each runs offline with `--mock-llm` (and is tested with mocked HTTP):

| Recipe | What it does |
| --- | --- |
| [`website-change-watcher`](recipes/website-change-watcher.yaml) | Hourly: extract part of a page, compare with the last run, LLM describes the change. |
| [`rss-digest`](recipes/rss-digest.yaml) | Weekday mornings: RSS titles and links to an LLM-written digest. |
| [`price-drop-alert`](recipes/price-drop-alert.yaml) | Every 6h: alert when a price is below a threshold and a new low. |
| [`github-issues-digest`](recipes/github-issues-digest.yaml) | Daily: issues updated in the last 24h (PRs filtered out), triaged by an LLM. |
| [`uptime-incident-note`](recipes/uptime-incident-note.yaml) | Every 5m: probe a URL; on 5xx or network error, draft an incident note. |

## Library use

```ts
import { loadConfig, loadJobFile, RunStore, runJob, Scheduler } from "cron-agents";

const config = loadConfig();
const store = new RunStore(config.dbPath);
const run = await runJob(loadJobFile("jobs/rss-digest.yaml"), { config, store }, { trigger: "cli" });
console.log(run.status, run.outputs);
```

`runJob` and `Scheduler` accept an injectable `fetch`, `sleep`, `clock` and `sendMail`, which is how the test suite runs fully offline.

## Data handling

- Run history (step outputs such as fetched pages and model replies, logs, token counts) is stored locally in SQLite.
  Large outputs are truncated before storage (256 KB per step). Old runs are pruned per `history.keep`.
- Prompts and fetched content are sent only to the LLM provider and URLs you configure. There is no telemetry.
- API keys are read from environment variables at call time and never written to the database or logs.
  Credentials in URLs (user:pass, `token=`-style query parameters, Slack/Discord webhook paths) are redacted in logs.
- Template output is not redacted: if a job puts `{{ env.SECRET }}` into a message, it will be sent and stored.

## Limitations (v0.1)

- Single process. Concurrency policies are per scheduler process; there is no distributed locking.
- Missed schedules while the daemon is down are not replayed. On start, runs left `running` by a crashed process are marked `failed`
  (this also affects a `cron-agents run` in progress against the same database at that moment).
- Steps run sequentially; no branching or loops beyond `condition`.
- `extract` uses a lightweight HTML parser, not a browser: no JavaScript rendering.
- The mock LLM is deterministic and dumb on purpose (echoes the prompt or returns `mock.response`).
- Cost is reported only when the provider returns it or you configured a matching price entry.
- Retries use deterministic backoff without jitter.
- Timezone data comes from Node's ICU; DST behaviour follows croner (a fixed-time job in a spring-forward gap runs right after the gap; in a repeated hour it runs once).

## Roadmap

- Per-step retries and `if:` guards on any step
- `foreach` over lists (e.g. summarise each feed item)
- Telegram and ntfy notifiers; Markdown-to-Slack formatting
- Persisted key-value state for jobs beyond `last`
- Pause/resume and enable/disable from the web UI; run cancellation button
- Prometheus metrics endpoint
- Docker image and systemd unit examples

See [docs/good-first-issues.md](docs/good-first-issues.md) for well-scoped starter tasks.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Security issues: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. Copyright 2026 Anand Mishra.
