import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import { readViewHint } from "../../../view-bridge/src/env";
import { isHomeView } from "./home-view";
import { readHostHint } from "./workbench-remote";

declare const __DSH_SPACES_CLIENT_CHUNK__: string | undefined;
declare const require: { async(path: string): Promise<typeof import("./host-view")> };

export const inject = ["slots", "connection"];

/**
 * The actual manager owns the management application. Other compatible top-level
 * clients add an in-place rail without replacing their root or gaining manager Remotes.
 * Embedded workspace children retain only their lightweight view bridge.
 */
export async function apply(ctx: Context): Promise<void> {
  const hint = readHostHint();
  // Presentation markers do not grant rights. Manager identity still comes from the Host.
  const embedded = typeof window !== "undefined" && window.parent !== window;
  if (typeof window !== "undefined" && isHomeView(window.location.href)) return;
  if (hint?.role === "manager") return;
  if (embedded && readViewHint()) return;
  const connection: ConnectionHandle = ctx.get("connection");
  const { mountHostView } = typeof __DSH_SPACES_CLIENT_CHUNK__ === "undefined"
    ? await import("./host-view")
    : await require.async(__DSH_SPACES_CLIENT_CHUNK__);
  await mountHostView(ctx, connection);
}
