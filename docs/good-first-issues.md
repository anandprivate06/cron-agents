# Good first issues

Well-scoped tasks for new contributors. Each one is independent. Comment on the matching GitHub issue
(or open one using the title below) before starting so work is not duplicated. Run `npm run check` before opening a PR.

---

### 1. Add a `telegram` notify channel

**Context:** Many people get alerts on Telegram. The Bot API accepts `POST https://api.telegram.org/bot<token>/sendMessage` with `{ chat_id, text }`.
**Acceptance criteria:**
- `channel: telegram` with `chatId` and token read from an env var named by `tokenEnv` (default `TELEGRAM_BOT_TOKEN`).
- The token never appears in logs or stored outputs (extend `redactUrl`).
- Validation in `parseStep` (`chatId` required); test with `mockFetch` asserting URL and body; README section.
**Pointers:** `src/steps/notify.ts`, `src/steps/http-util.ts` (`redactUrl`), `src/config.ts` (`STEP_KEYS.notify`), `test/pipeline.test.ts` ("notify channels").

### 2. Add an `ntfy` notify channel

**Context:** [ntfy](https://ntfy.sh) is a popular self-hostable push service: `POST <server>/<topic>` with the message as the body and an optional `Title` header.
**Acceptance criteria:** `channel: ntfy` with `url` (server + topic); `title` sent as the `Title` header; optional `priority`; test + docs.
**Pointers:** `src/steps/notify.ts`, `test/pipeline.test.ts`.

### 3. `cron-agents next <job> [-n 10]` command

**Context:** When writing cron expressions with timezones it helps to see upcoming fire times.
**Acceptance criteria:** prints the next N run times both in UTC and in the job's timezone; `--json` option; works for interval schedules (anchored at "now"); exits 1 for unknown jobs.
**Pointers:** `src/cli.ts`, `nextRuns` in `src/schedule.ts`.

### 4. Cancel button for running runs in the web UI

**Context:** The scheduler can already cancel runs (that is how `replace` works) but the UI cannot.
**Acceptance criteria:** `POST /runs/:id/cancel` (same CSRF/Origin/Host checks as "Run now"), a `Scheduler.cancel(runId)` method, a button on the run page while running; a test in `test/web.test.ts` and one in `test/scheduler.test.ts`.
**Pointers:** `src/web/server.ts`, `src/scheduler.ts` (`active.controller`).

### 5. Show a per-job cost and token summary

**Context:** Run history stores tokens and cost per run; nobody sums them yet.
**Acceptance criteria:** `RunStore.usageSummary(job, sinceMs)` returning runs, tokens and known cost (and how many runs had unknown cost); shown on the job page for the last 24h and 30d; `cron-agents history <job>` prints a one-line total. Never treat unknown cost as zero without saying so.
**Pointers:** `src/store.ts`, `src/web/server.ts` (`jobPage`), `src/cli.ts`.

### 6. Add jitter to retry backoff

**Context:** Retries currently use deterministic delays. Jitter avoids thundering herds when many jobs fail together.
**Acceptance criteria:** `retries.jitter: true|false` (default false to keep behaviour), "full jitter" between 0 and the computed delay; `backoffDelay` accepts an injectable random function so tests stay deterministic.
**Pointers:** `backoffDelay` in `src/runner.ts`, `parseRetry` in `src/config.ts`, `test/runner.test.ts`.

### 7. `--watch` for `cron-agents run`

**Context:** While authoring a job it is handy to re-run it every time the YAML is saved.
**Acceptance criteria:** `cron-agents run my-job --watch --mock-llm` re-validates and re-runs on file change (debounced), prints validation errors without exiting, stops with Ctrl-C.
**Pointers:** `src/cli.ts` (the `start` command already watches the jobs directory).

### 8. More expression built-ins: `dateFormat` and `daysSince`

**Context:** Digests often need human dates ("Mon 1 Dec") and age checks ("issue older than 30 days").
**Acceptance criteria:** `dateFormat(value, timezone?, style?)` using `Intl.DateTimeFormat`; `daysSince(value)`; both handle invalid input by returning `null`; unit tests in `test/expression.test.ts`; README function list updated.
**Pointers:** `BUILTINS` in `src/expression.ts`.

### 9. Friendlier `validate` output with line numbers

**Context:** Errors currently name the path (`steps[2](price).if`) but not the line in the YAML file.
**Acceptance criteria:** when parsing from a file, include `file:line` for step-level issues using the `yaml` package's document/CST positions; snapshot-style test for a broken fixture.
**Pointers:** `parseJobYaml` / `parseStep` in `src/config.ts`, `yaml`'s `parseDocument` + `LineCounter`.

### 10. JSON schema for job files

**Context:** Editors (VS Code YAML extension) can autocomplete and validate YAML against a JSON Schema.
**Acceptance criteria:** `schema/job.schema.json` covering all job and step keys; README shows the `# yaml-language-server: $schema=...` header; a test checks that every key in `STEP_KEYS` appears in the schema so they cannot drift.
**Pointers:** `src/config.ts` (`STEP_KEYS`, `JOB_KEYS`), `recipes/`.

### 11. Recipe: weather-based reminder

**Context:** Recipes are the best documentation. A job using a free, keyless weather API (e.g. Open-Meteo) that reminds you to take an umbrella when rain probability is high.
**Acceptance criteria:** `recipes/rain-reminder.yaml` using `http` + `extract` (JSONPath) + `condition` + `llm` + `notify`; runs with `--mock-llm`; a test in `test/recipes.test.ts` with a fixture response; README recipe table updated.
**Pointers:** `recipes/`, `test/recipes.test.ts`.

### 12. Dockerfile and docker-compose example

**Context:** Many self-hosters run everything in containers.
**Acceptance criteria:** multi-stage `Dockerfile` (build, then a slim runtime with `npm ci --omit=dev`), non-root user, `/data` volume for history and `/jobs` for job files, `docker-compose.yml` example binding the UI to `127.0.0.1` on the host. Note in the README that inside a container the UI must bind to `0.0.0.0`, which requires `web.auth` and `web.allowedHosts`.
**Pointers:** `README.md`, `cron-agents.config.example.yaml`.

### 13. Prune logs of very old runs by age

**Context:** `history.keep` limits run count per job, but a job that runs every minute keeps a short window while a weekly job keeps years.
**Acceptance criteria:** optional `history.maxAgeDays`; pruning runs after each run and on daemon start; test in `test/store.test.ts` using explicit timestamps.
**Pointers:** `RunStore.prune` in `src/store.ts`, `buildConfig` in `src/config.ts`.
