# AGENTS.md

Commands live in `package.json`; doc links and `.sandbox/` path hygiene are enforced by `node scripts/check-docs.mjs`. Keep only irreducible safety and architectural boundaries here:

- **Never touch real `~/.dsh` or `profiles/web/`**: Always develop and test inside an isolated sandbox Home (`node scripts/setup-sandbox.mjs`). On Windows, pass an external `--temp-root` to `pnpm run check:all`.
- **Let-it-crash fault policy**: Record real failure stage and cause transparently; never add silent retries, hidden rollbacks, or auto-repairs (see `docs/let-it-crash.md`).
- **Single-writer Supervisor**: All space management mutations go through the per-Home Supervisor with protocol 2 epoch/revision guards.
- **No secret leakage in previews**: Model-route copy/sync confirmation previews must never expose API keys or credentials.
