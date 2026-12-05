# Contributing to DSH Spaces

## Local Setup

Never run development or test commands against your real `~/.dsh` or `profiles/web/`:

```powershell
pnpm install
node scripts/setup-sandbox.mjs
pnpm run build
pnpm test
node scripts/check-docs.mjs
```

On Windows, run `pnpm run check:all` with an external `--temp-root` outside the repository.

## Review Boundaries

- Follow the [let-it-crash fault policy](docs/let-it-crash.md) — surface real failure stages and causes rather than hiding them behind silent retries or automatic repairs.
- Keep `README.md` user-facing and avoid linking to untracked `.sandbox/` or temporary check directories (verified by `node scripts/check-docs.mjs`).
- See [Architecture](docs/architecture.md) and [Management Contract](tasks/merge-contract-v2.md) before changing Supervisor or Workbench protocols.
