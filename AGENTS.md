# AGENTS.md

Commands live in `package.json`; doc links, anchor targets, and `.sandbox/` path hygiene are enforced by `pnpm run check:docs` (`scripts/check-docs.mjs`, included in `pnpm run check:all`). Keep only irreducible safety and architectural boundaries here (do not mirror facts readable directly from code):

- **Never touch real `~/.dsh` or `profiles/web/`**: Always develop and test inside an isolated sandbox Home (`node scripts/setup-sandbox.mjs`). On Windows, pass an external `--temp-root` to `pnpm run check:all`.
- **Let-it-crash fault policy**: Record real failure stage and cause transparently; never add silent retries, hidden rollbacks, or auto-repairs (see [docs/let-it-crash.md](docs/let-it-crash.md)).
- **Preserve fault evidence**: Keep `.dsh-spaces-control/failures/` records intact when diagnosing failures rather than clearing them silently.
- **Single-writer Supervisor & no external discovery**: All space management mutations go through the per-Home Supervisor with protocol 2 epoch/revision guards; unregistered manual DSH processes are never discovered or adopted.
- **No secret leakage in previews**: Model-route copy confirmation previews must never expose API keys or credentials.
- **Zero `zod` in browser bundle**: Keep `packages/supervisor/lib/workbench-app.js` free of `zod`.
- **Register test files**: Whenever adding or moving a test file, register it in `package.json` (`pnpm run check:test-lists` enforces coverage).
