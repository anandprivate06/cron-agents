# Contributing to cron-agents

Thanks for helping! Bug reports, docs fixes, recipes and code are all welcome.

## Development setup

```bash
git clone <your fork> && cd cron-agents
npm install
npm run check      # lint + typecheck + tests + build
```

Node.js 20 or newer. Tests use the built-in `node:test` runner: `npm test` compiles `src/` and `test/` to
`build-test/` and runs every `*.test.js`. Pass extra flags through, e.g. `npm test -- --test-name-pattern=queue`.

## Ground rules

- **Tests stay offline.** Never call real APIs in tests. Use `mockFetch` from `test/helpers.ts` and the `mock` LLM provider.
- **Keep runtime dependencies minimal.** Discuss new dependencies in an issue first.
- **No `eval`/`new Function`.** Templates and conditions go through `src/expression.ts`.
- **Don't guess prices.** Cost only comes from provider-reported usage or the user's pricing table.
- Validate untrusted input (job files, HTTP responses, form posts) and escape everything rendered in the web UI with `esc()`.

## Project layout

| Path | What lives there |
| --- | --- |
| `src/config.ts` | Config + job YAML parsing and validation |
| `src/schedule.ts` | Cron/interval next-run computation (croner) |
| `src/expression.ts`, `src/template.ts` | Sandboxed expression language and `{{ }}` templates |
| `src/steps/` | One file per step type, registered in `steps/index.ts` |
| `src/llm/providers.ts` | OpenAI-compatible, Anthropic and mock providers; cost calculation |
| `src/runner.ts` | Executes one run: retries, timeouts, cancellation, persistence |
| `src/scheduler.ts` | Timers and concurrency policies |
| `src/store.ts` | SQLite run history |
| `src/web/` | Server-rendered web UI |
| `src/cli.ts` | Command-line interface |
| `recipes/` | Example jobs (each must run with `--mock-llm` and have a test in `test/recipes.test.ts`) |

## Adding a step type

1. Add the step interface to `src/types.ts` and its keys/validation to `parseStep` in `src/config.ts`.
2. Implement `src/steps/<type>.ts` as a `StepExecutor` and register it in `src/steps/index.ts`.
3. Respect `ctx.signal` (timeouts/cancellation) and log through `ctx.log`. Never log secrets.
4. Add tests in `test/pipeline.test.ts` and document the step in the README.

## Pull requests

- One logical change per PR, with tests. Run `npm run check` before pushing.
- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Update `CHANGELOG.md` under an "Unreleased" heading for user-visible changes.

Starter tasks: [docs/good-first-issues.md](docs/good-first-issues.md).

By contributing you agree that your contributions are licensed under the Apache-2.0 license.
