# @dsh-spaces/supervisor

Private, unpublished component bundled inside `dsh-spaces` (not published separately to npm). Fault policy: [docs/let-it-crash.md](../../docs/let-it-crash.md).

Runs the per-Home single-writer management Supervisor bound to `127.0.0.1` and serves the workbench UI bundle (`workbench-app.js`). Build from the repository root with `pnpm run build:spaces`; inspect `packages/supervisor/src/` for CLI flags and protocol details.

Development runs must use a disposable `--home` without `--allow-real-home` (never target `~/.dsh`). Unregistered manual DSH processes are not discovered or adopted.
