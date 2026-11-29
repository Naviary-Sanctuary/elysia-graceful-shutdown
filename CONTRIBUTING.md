# Contributing

Thank you for contributing to `elysia-graceful-shutdown`.

## Scope

This repository provides graceful shutdown for Elysia applications using the Bun adapter. Keep changes focused on HTTP request draining, shutdown lifecycle hooks, and server termination.

Bun 1.4.0 is the minimum supported runtime because it allows `server.stop(true)` to close active connections after graceful `server.stop(false)` has started. CI runs the full suite on the minimum and latest stable Bun with both Elysia 1.4.29 and its latest compatible release. Each combination installs the packed plugin into a consumer project, emits declarations for an exported app, and serves an HTTP request before shutdown.

## Local checks

```bash
bun install --frozen-lockfile
bun run lint
bun run fmt:check
bun run typecheck
bun run test
bun pm pack --dry-run
```

Packing and publishing run `prepack`, which builds the JavaScript and type declarations in `dist`. Do not use `--ignore-scripts` when preparing a release unless you have already built and verified the package contents.

## Before you open a pull request

1. Open or reference an issue when the change affects public API or package behavior.
2. Keep changes narrowly scoped and explain the motivation.
3. Update docs when user-facing behavior changes.

## Git hooks

This repository uses Lefthook.

- `pre-commit` runs fast staged-file checks for lint and formatting.
- hooks are contributor-local and are not installed for package consumers.

Install or reinstall them locally with `bun run hooks:install`.

## Pull request checklist

- PR CI runs lint, format, typecheck, test, build, and package checks automatically.
- the change is focused and documented;
- scripts in the local checks section pass;
- package exports and compatibility with the minimum Bun version were kept intact;
- new behavior includes tests or a clear explanation for why tests are not needed.
