import { createElement, useSyncExternalStore, type CSSProperties, type ReactElement } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import { MotionRoot } from "../../../../src/shared/ui/motion";
import { mountStaticClientStyle } from "./client-style";
import { readViewHint } from "../../../view-bridge/src/env";
import { NativeHostController } from "./ui/native-controller";
import { desktopBrowserBridge, type DesktopBrowserBridge } from "./ui/native-guest-transport";
import { NativeHostShell } from "./ui/native-shell";
import { NATIVE_HOST_CSS } from "./ui/native-styles";
import { WebHostShell, HOST_SHELL_CSS } from "./host-shell";
import { WebHostController } from "./ui/web-host-controller";
import { isHomeView } from "./home-view";
import { hostTexts } from "./ui/host-texts";
import type { UiLocale } from "../../../../src/shared/i18n/locale";
import { publicGuideDetail } from "./guide-detail";
import { SpacesPanelIcon } from "./icon";
import type { WorkbenchGuideApi } from "../types";
import type { PortalSnapshot } from "../../../../src/shared/space-host";
import { publicWorkbenchErrorMessage } from "../../../../src/shared/workbench-errors";
import { setStaticAssetResolver } from "../../../../src/shared/static-asset-url";
import { TYPERT_REMOTE } from "../typert.remote-client";
import {
  createWorkbenchGuideRemote,
  readHostHint,
  WorkbenchRemoteError,
} from "./workbench-remote";
/** Panel identity shared by the sidebar entry and the main panel key. */
export const SPACES_PANEL_ID = "dsh-spaces";
/** English fallback; live sidebar text comes from the label thunk. */
export const SPACES_PANEL_LABEL = "Workbench";

/* The host module wrapper passes the module loader's require as the factory
   argument; esbuild keeps a bare require reference verbatim in CJS output, and
   the host package-asset route serves plugins/dsh-spaces/assets immutably. */
declare const require: { asset(path: string): string };
setStaticAssetResolver(file => require.asset(`plugins/dsh-spaces/assets/${file}`));

export const inject = ["slots", "connection"];

/**
 * The actual manager owns the management application. Other compatible top-level
 * clients add an in-place rail without replacing their root or gaining manager Remotes.
 * Embedded workspace children retain only their lightweight view bridge.
 */
export async function apply(ctx: Context): Promise<(() => Promise<void>) | void> {
  const connection: ConnectionHandle = ctx.get("connection");
  const hint = readHostHint();
  // Presentation markers do not grant rights. Manager identity still comes from the Host.
  const embedded = typeof window !== "undefined" && window.parent !== window;
  if (typeof window !== "undefined" && isHomeView(window.location.href)) return;
  if (hint?.role === "manager") return;
  if (embedded && readViewHint()) return;
  const guide = createWorkbenchGuideRemote(connection);
  const nativeBridge = desktopBrowserBridge();
  if (nativeBridge) {
    let unmountRemote: (() => Promise<void>) | undefined;
    let mountedGuide: { dispose(): Promise<void> } | undefined;
    const native = ctx.inject(["remote"], async (remoteCtx) => {
      unmountRemote = await remoteCtx.remote.$mount(TYPERT_REMOTE);
      mountedGuide = remoteCtx.inject(["remote.workbenchGuide"], inner => {
        const streamed: WorkbenchGuideApi = {
          ...guide,
          observePresentation: signal => observePresentationStream(inner.remote.workbenchGuide, signal),
        };
        mountNativeHostOverlay(inner, streamed, nativeBridge);
      });
      try {
        await mountedGuide;
      } catch (error) {
        await mountedGuide.dispose();
        await unmountRemote();
        throw error;
      }
      remoteCtx.effect(() => async () => {
        await mountedGuide?.dispose();
        await unmountRemote?.();
      });
    });
    try {
      await native;
    } catch (error) {
      await native.dispose();
      throw error;
    }
    ctx.effect(() => async () => {
      await native.dispose();
    });
    return;
  }
  const host = new WebHostController(guide);
  if (typeof document !== "undefined") ctx.effect(() => mountStaticClientStyle(document, "dsh-spaces", "host-shell.css", HOST_SHELL_CSS + NATIVE_HOST_CSS));
  // The host keeps its own root, branding, native chrome and live conversation.
  ctx.slots.inject("shell.overlay", () => ctx.slots.register(
    { name: "shell.overlay", id: "dsh-spaces-host-shell" }, () =>
      createElement(MotionRoot, null, createElement(WebHostShell, { controller: host })),
  ));
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: SPACES_PANEL_ID,
        order: 100,
        label: () => hostTexts().panelLabel,
      },
      SpacesPanelIcon,
    ),
  );
  ctx.slots.inject("main", () =>
    ctx.slots.register({ name: "main", key: SPACES_PANEL_ID }, () =>
      createElement(MotionRoot, null, createElement(ReturnToWorkbenchPanel, { host })),
    ),
  );
}

type PresentationStreamItem = { type: "snapshot"; snapshot: PortalSnapshot } | { type: "ping" };
type ObservePresentationRemote = {
  observePresentation(signal?: AbortSignal): AsyncIterable<PresentationStreamItem> & { dispose(): void };
};

function presentationStreamError(error: unknown): WorkbenchRemoteError {
  const endpoint = "workbenchGuide/observePresentation";
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    const code = (error as { code: string }).code;
    const message = publicWorkbenchErrorMessage(code, (error as { message?: unknown }).message);
    if (message !== null) return new WorkbenchRemoteError(code, message, { endpoint, failureKind: "backend-error" });
  }
  return new WorkbenchRemoteError(null, "The workbench request failed.", { endpoint, failureKind: "rpc-transport" });
}

async function* observePresentationStream(remote: ObservePresentationRemote, signal: AbortSignal): AsyncGenerator<PresentationStreamItem> {
  let handle: (AsyncIterable<PresentationStreamItem> & { dispose(): void }) | null = null;
  try {
    handle = remote.observePresentation(signal);
    for await (const item of handle) {
      if (signal.aborted) return;
      yield item;
    }
  } catch (error) {
    if (signal.aborted) return;
    throw presentationStreamError(error);
  } finally {
    handle?.dispose();
  }
}

/**
 * Mount the native Desktop shell into `shell.overlay` with a slot-scoped
 * controller lifetime that survives non-terminal remounts and tracks manual replacements.
 */
export function mountNativeHostOverlay(
  ctx: Pick<Context, "effect" | "slots">,
  guide: WorkbenchGuideApi,
  nativeBridge: DesktopBrowserBridge,
): void {
  let active = new NativeHostController(guide, nativeBridge);
  const handleControllerChange = (next: NativeHostController): void => {
    active = next;
  };
  ctx.effect(() => () => active.stop());
  if (typeof document !== "undefined") {
    ctx.effect(() => mountStaticClientStyle(document, "dsh-spaces", "host-shell.css", HOST_SHELL_CSS + NATIVE_HOST_CSS));
  }
  ctx.slots.inject("shell.overlay", () => ctx.slots.register(
    { name: "shell.overlay", id: "dsh-spaces-native-shell" }, () => {
      if (active.disposedBeforeTerminal) active = new NativeHostController(guide, nativeBridge);
      return createElement(MotionRoot, null, createElement(NativeHostShell, {
        controller: active,
        onControllerChange: handleControllerChange,
      }));
    },
  ));
}

const panelStyle: CSSProperties = {
  height: "100%",
  padding: "24px",
  color: "var(--dsw-alias-label-primary, #1f2328)",
  background: "var(--dsw-alias-bg-base, #fff)",
  borderRadius: "12px",
  boxShadow: "0 20px 48px -16px rgba(0,0,0,0.28)",
  overflow: "auto",
};
const bodyStyle: CSSProperties = {
  margin: "0 0 16px",
  color: "var(--dsw-alias-label-secondary, #5b6168)",
};
const primaryButtonStyle = (busy: boolean): CSSProperties => ({
  padding: "8px 14px",
  borderRadius: "8px",
  border: "none",
  background: "var(--dsw-alias-button-primary-fill, #5865f2)",
  color: "#fff",
  cursor: busy ? "progress" : "pointer",
  boxShadow: "0 6px 18px -8px rgba(0,0,0,0.45)",
  transition: "transform 120ms cubic-bezier(0.2,0,0,1), box-shadow 200ms cubic-bezier(0.2,0,0,1)",
});
const alertStyle: CSSProperties = {
  color: "var(--dsw-alias-label-error, #d1242f)",
  border: "1px solid var(--dsw-alias-label-error, #d1242f)",
  borderRadius: "8px",
  padding: "8px 10px",
};
const copyButtonStyle: CSSProperties = {
  padding: "8px 14px",
  borderRadius: "8px",
  border: "1px solid var(--dsw-alias-border-l3, #d0d7de)",
  background: "transparent",
  color: "var(--dsw-alias-label-primary, #1f2328)",
  cursor: "pointer",
  transition: "background-color 120ms cubic-bezier(0.2,0,0,1), transform 120ms cubic-bezier(0.2,0,0,1)",
};

export type GuidePanelMode = "loading" | "failed" | "blocked" | "init" | "init-failed" | "enter" | "enter-failed";

export interface GuidePanelViewProps {
  locale: UiLocale;
  mode: GuidePanelMode;
  error: string | null;
  status: string | null;
  busy: "role" | "enter" | "initialize" | null;
  onEnter?: () => void;
  onInitialize?: () => void;
}

/** Pure view for SSR tests. Error cards never include retry or reinitialize actions. */
export function GuidePanelView({
  locale,
  mode,
  error,
  status,
  busy,
  onEnter,
  onInitialize,
}: GuidePanelViewProps): ReactElement {
  const copy = hostTexts(locale);
  const detail = error ? publicGuideDetail(error) : null;
  const action =
    mode === "init" || mode === "enter-failed"
      ? {
          name: "initialize" as const,
          label:
            busy === "initialize" ? copy.initBusy : mode === "enter-failed" ? copy.startWorkbench : copy.initialize,
          onClick: onInitialize,
          busy: busy === "initialize",
        }
      : mode === "enter"
        ? {
            name: "enter" as const,
            label: busy === "enter" ? copy.enterBusy : copy.enterAction,
            onClick: onEnter,
            busy: busy === "enter",
          }
        : null;
  return createElement(
    "div",
    {
      className: "dsh-spaces-return",
      "data-dsh-spaces-guide": mode,
      style: panelStyle,
    },
    createElement("h1", { style: { fontSize: "20px", margin: "0 0 8px" } }, guideTitle(locale, mode)),
    createElement("p", { style: bodyStyle }, guideBody(locale, mode)),
    mode === "loading" ? createElement("p", { role: "status" }, copy.guideChecking) : null,
    action
      ? createElement(
          "button",
          {
            type: "button",
            "data-dsh-spaces-action": action.name,
            disabled: busy !== null,
            onClick: action.onClick,
            style: primaryButtonStyle(action.busy),
          },
          action.label,
        )
      : null,
    status ? createElement("p", { role: "status" }, status) : null,
    detail
      ? createElement(
          "div",
          { "data-dsh-spaces-error": mode },
          createElement("p", { role: "alert", style: alertStyle }, detail),
          createElement(
            "button",
            {
              type: "button",
              "data-dsh-spaces-copy": "details",
              style: copyButtonStyle,
              onClick: () => {
                const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
                void clipboard?.writeText(detail);
              },
            },
            copy.copyDetails,
          ),
        )
      : null,
  );
}

/** In-place panel sharing the rail's presentation client; never navigates the outer document. */
export function ReturnToWorkbenchPanel({ host }: { host: WebHostController }): ReactElement {
  const ui = useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot);
  const copy = hostTexts();
  const status = ui.phase === "initialize" ? copy.guideInitBody
    : ui.phase === "start" ? copy.startBody
    : ui.phase === "ready" ? copy.enterTitle
    : ui.phase === "stopping" ? copy.guideStopping
    : ui.phase === "service-stopped" ? copy.guideStopped
    : ui.phase === "failed" ? copy.serviceUnavailable
    : copy.connecting;
  return createElement(
    "section",
    { className: "dsh-spaces-return", "data-dsh-spaces-guide": ui.phase, style: panelStyle },
    createElement("h1", { style: { fontSize: "20px", margin: "0 0 8px" } }, copy.title),
    createElement("p", { style: bodyStyle }, status),
    ui.error ? createElement("p", { role: "alert", style: alertStyle }, ui.error) : null,
    ui.detail ? createElement("pre", { style: { ...alertStyle, whiteSpace: "pre-wrap" } }, ui.detail) : null,
    host.phaseNeedsAction ? createElement("button", {
      type: "button",
      "data-dsh-spaces-action": "initialize",
      onClick: () => void host.initialize(),
      style: primaryButtonStyle(false),
    }, ui.phase === "start" ? copy.startWorkbench : copy.initialize) : null,
    ui.phase === "ready" ? createElement("button", {
      type: "button",
      "data-dsh-spaces-action": "enter",
      onClick: () => host.select("@settings"),
      style: primaryButtonStyle(false),
    }, copy.enterAction) : null,
  );
}

function guideTitle(locale: UiLocale, mode: GuidePanelMode): string {
  if (mode === "blocked" || mode === "enter-failed") return hostTexts(locale).blockedTitle;
  if (mode === "enter") return hostTexts(locale).enterTitle;
  if (mode === "failed") return hostTexts(locale).blockedTitle;
  return hostTexts(locale).initialize;
}

function guideBody(locale: UiLocale, mode: GuidePanelMode): string {
  if (mode === "blocked") return hostTexts(locale).blockedBody;
  if (mode === "failed") return hostTexts(locale).roleFailed;
  if (mode === "init-failed") return hostTexts(locale).guideUnavailable;
  if (mode === "enter-failed") return hostTexts(locale).startBody;
  if (mode === "enter") return hostTexts(locale).startBody;
  if (mode === "loading") return hostTexts(locale).guideChecking;
  return hostTexts(locale).guideInitBody;
}
