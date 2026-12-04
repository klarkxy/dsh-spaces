import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import { readViewHint } from "../../../view-bridge/src/env";
import { isHomeView } from "./home-view";
import { hostScopeActive } from "./host-scope";
import { readHostHint } from "./workbench-remote";

declare const __DSH_SPACES_CLIENT_CHUNK__: string | undefined;
declare const __DSH_SPACES_CLIENT_CHUNK_REVISION__: string;
declare const require: { async(path: string): Promise<typeof import("./host-view") & { revision: string }> };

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
  let hostView: typeof import("./host-view");
  try {
    if (typeof __DSH_SPACES_CLIENT_CHUNK__ === "undefined") {
      hostView = await import("./host-view");
    } else {
      const chunk = await require.async(__DSH_SPACES_CLIENT_CHUNK__);
      if (!hostScopeActive(ctx)) return;
      if (chunk.revision !== __DSH_SPACES_CLIENT_CHUNK_REVISION__) throw new Error("Spaces host chunk does not match the client entry");
      hostView = chunk;
    }
  } catch (error) {
    ctx.logger.error("Could not load the Spaces host shell", error);
    throw error;
  }
  if (!hostScopeActive(ctx)) return;
  await hostView.mountHostView(ctx, connection);
}
