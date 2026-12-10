# @dsh-spaces/view-bridge

Lightweight DSH host plugin installed into ordinary spaces by the Supervisor to handle the parent view handshake. It carries no management authority and is not a standalone user install unit (bundled in `dsh-spaces` via `pnpm run pack:plugin`).

Handshake or origin failures are reported as view errors without automatic reconnect or recovery. Fault policy: [docs/let-it-crash.md](../../docs/let-it-crash.md).
