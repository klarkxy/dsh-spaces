import type { WorkbenchController } from "./store";
import type { SpaceSurfaceView as ViewHandshakeConfig } from "../../../../src/shared/space-host";
import { PORTAL_SPACE_RE, isNativeSpaceTarget } from "../../../../src/shared/space-host";

export interface SurfaceSelection { requestId: number; target: string | null; targetGeneration?: number }
export function parseSurfaceSelection(event: { source: unknown; origin: string; data: unknown },
  parent: unknown, view: ViewHandshakeConfig): SurfaceSelection | null {
  if (!parent || event.source !== parent || event.origin !== view.parentOrigin || !event.data ||
      typeof event.data !== "object" || Array.isArray(event.data)) return null;
  const row = event.data as Record<string, unknown>;
  if (!["channel,generation,requestId,serviceEpoch,source,spaceId,target,type",
      "channel,generation,requestId,serviceEpoch,source,spaceId,target,targetGeneration,type"].includes(Object.keys(row).sort().join(",")) ||
      row.source !== "dsh-spaces-surface-parent" || row.type !== "select" ||
      row.serviceEpoch !== view.serviceEpoch || row.spaceId !== view.spaceId || row.generation !== view.generation ||
      row.channel !== view.channel || !Number.isSafeInteger(row.requestId) || (row.requestId as number) < 1 ||
      !(row.target === null || isNativeSpaceTarget(row.target)) ||
      ("targetGeneration" in row && (row.target === null || row.target === "@settings" || !Number.isSafeInteger(row.targetGeneration) || (row.targetGeneration as number) < 0))) return null;
  return { requestId: row.requestId as number, target: row.target as string | null,
    ...("targetGeneration" in row ? { targetGeneration: row.targetGeneration as number } : {}) };
}

export type SurfaceIntent =
  | { intent: "create"; requestId: number }
  | { intent: "detail"; requestId: number; targetSpaceId: string };
/**
 * The desktop shell asks the manager for a new space or a space detail page
 * with one closed intent. Presentation only inside the existing manager
 * handshake: no right, no credential and no management request.
 */
export function parseSurfaceIntent(event: { source: unknown; origin: string; data: unknown },
  parent: unknown, view: ViewHandshakeConfig): SurfaceIntent | null {
  if (!parent || event.source !== parent || event.origin !== view.parentOrigin || !event.data ||
      typeof event.data !== "object" || Array.isArray(event.data)) return null;
  const row = event.data as Record<string, unknown>;
  if (row.source !== "dsh-spaces-surface-parent" || row.type !== "intent" ||
      row.serviceEpoch !== view.serviceEpoch || row.spaceId !== view.spaceId || row.generation !== view.generation ||
      row.channel !== view.channel || !Number.isSafeInteger(row.requestId) || (row.requestId as number) < 1) return null;
  const keys = Object.keys(row).sort().join(",");
  if (row.intent === "create") {
    if (keys !== "channel,generation,intent,requestId,serviceEpoch,source,spaceId,type") return null;
    return { intent: "create", requestId: row.requestId as number };
  }
  if (row.intent === "detail") {
    if (keys !== "channel,generation,intent,requestId,serviceEpoch,source,spaceId,targetSpaceId,type") return null;
    if (typeof row.targetSpaceId !== "string" || !PORTAL_SPACE_RE.test(row.targetSpaceId)) return null;
    return { intent: "detail", requestId: row.requestId as number, targetSpaceId: row.targetSpaceId };
  }
  return null;
}

/** Navigation only, authorized by the existing manager parent handshake. No start/stop/submit relay. */
export function attachSurfaceBridge(controller: WorkbenchController, view: ViewHandshakeConfig,
  parent: Pick<Window, "postMessage">, listen: (fn: (event: MessageEvent) => void) => () => void,
  systemPage?: (page: "settings" | null) => void): () => void {
  let pending: SurfaceSelection | null = null, stopped = false, lastRequest = 0, lastIntent = 0;
  let page: "settings" | null = null;
  const answer = (request: SurfaceSelection, type: "selected" | "selection-failed") => {
    if (stopped) return;
    parent.postMessage({ source: "dsh-spaces-surface", type, requestId: request.requestId, target: request.target,
      serviceEpoch: view.serviceEpoch, spaceId: view.spaceId, generation: view.generation, channel: view.channel }, view.parentOrigin);
  };
  let initiated = false, selecting = false;
  const check = () => {
    if (!pending || stopped) return;
    const ui = controller.getSnapshot(), request = pending;
    if (ui.boot === "loading") return;
    if (ui.state?.serviceEpoch !== view.serviceEpoch || ui.state?.managerId !== view.spaceId ||
        ui.state?.availability === "unavailable" || ui.boot === "error") {
      pending = null; answer(request, "selection-failed"); return;
    }
    if (selecting) return;
    if (initiated && ui.viewError?.spaceId === request.target) {
      pending = null; answer(request, "selection-failed"); return;
    }
    if (!initiated) {
      initiated = true;
      if (request.target === "@settings") {
        if (!systemPage) { pending = null; answer(request, "selection-failed"); return; }
        page = "settings";
        systemPage(page);
        controller.closeOverlay(); controller.selectHome();
        controller.openSettings();
      } else if (request.target === null) { page = null; if (systemPage) { systemPage(null); controller.closeOverlay(); } controller.selectHome(); }
      else {
        selecting = true;
        page = null;
        if (systemPage) { systemPage(null); controller.closeOverlay(); }
        void Promise.resolve(controller.selectRunningSpace(request.target, () => !stopped && pending === request, request.targetGeneration)).then(accepted => {
          if (stopped || pending !== request) return;
          selecting = false;
          if (!accepted) { pending = null; answer(request, "selection-failed"); }
          else check();
        }, () => {
          if (stopped || pending !== request) return;
          selecting = false; pending = null; answer(request, "selection-failed");
        });
        return;
      }
      if (pending) check();
      return;
    }
    if (ui.selected === (request.target === "@settings" ? "home" : request.target ?? "home") &&
        (request.target !== "@settings" || ui.overlay?.type === "settings") && ui.pendingId === null) {
      pending = null; answer(request, "selected");
    }
  };
  const removeListener = listen(event => {
    const intent = parseSurfaceIntent(event, parent, view);
    if (intent) {
      if (stopped || intent.requestId <= lastIntent) return;
      lastIntent = intent.requestId;
      controller.recheckHiddenObservation?.(false);
      // Only the native surface knows this intent, and only its settings page
      // may open the create dialog or space detail on top of it.
      if (!systemPage || page !== "settings") return;
      const ui = controller.getSnapshot();
      const onSettings = ui.overlay?.type === "settings" || Boolean(ui.overlay && "overSettings" in ui.overlay && ui.overlay.overSettings);
      if (ui.selected !== "home" || !onSettings) return;
      if (intent.intent === "create") controller.openCreate();
      else controller.openDetail(intent.targetSpaceId);
      return;
    }
    const request = parseSurfaceSelection(event, parent, view);
    if (!request || stopped || request.requestId <= lastRequest) return;
    lastRequest = request.requestId;
    pending = request; initiated = false; selecting = false;
    controller.recheckHiddenObservation?.(false);
    check();
  });
  const unsubscribe = controller.subscribe(check);
  parent.postMessage({ source: "dsh-spaces-surface", type: "ready", serviceEpoch: view.serviceEpoch,
    spaceId: view.spaceId, generation: view.generation, channel: view.channel }, view.parentOrigin);
  return () => { stopped = true; pending = null; removeListener(); unsubscribe(); };
}
