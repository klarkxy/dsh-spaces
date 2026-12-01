import React, { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { setStaticAssetResolver } from "../../../../src/shared/static-asset-url";
import type { SpaceSurfaceView } from "../../../../src/shared/space-host";
import type { WorkbenchState } from "../../../../src/shared/workbench";
import type { WorkbenchStartupStatus } from "../../../../src/shared/workbench-startup";
import { InlineError } from "./inline-error";
import { WorkbenchApp } from "./app";
import { createHttpWorkbenchApi } from "./http-api";
import { resolveUiLocale } from "../../../../src/shared/i18n/locale";
import { t } from "./i18n";

setStaticAssetResolver(file => `/assets/${file}`);

const CONFIG_GLOBAL = "__DSH_SPACES_WORKBENCH__";
const CONFIG_ELEMENT_ID = "dsh-spaces-workbench-config";

type StandaloneConfig = {
  surface: SpaceSurfaceView | null;
  contained: boolean;
  native: boolean;
  system: boolean;
};

function parseSurface(value: unknown): SpaceSurfaceView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.parentOrigin !== "string" || typeof row.serviceEpoch !== "string" ||
      typeof row.spaceId !== "string" || typeof row.channel !== "string" ||
      typeof row.generation !== "number" || !Number.isSafeInteger(row.generation)) return null;
  return {
    parentOrigin: row.parentOrigin,
    serviceEpoch: row.serviceEpoch,
    spaceId: row.spaceId,
    generation: row.generation,
    channel: row.channel,
  };
}

function parseConfig(value: unknown): StandaloneConfig {
  const row = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    surface: parseSurface(row.surface),
    contained: row.contained === true,
    native: row.native === true,
    system: row.system === true,
  };
}

function readConfig(): StandaloneConfig {
  const globalObject = globalThis as Record<string, unknown>;
  if (globalObject[CONFIG_GLOBAL]) return parseConfig(globalObject[CONFIG_GLOBAL]);
  const element = typeof document === "undefined" ? null : document.getElementById(CONFIG_ELEMENT_ID);
  if (!element) return parseConfig(null);
  try {
    const parsed = parseConfig(JSON.parse(element.textContent ?? "{}"));
    globalObject[CONFIG_GLOBAL] = parsed;
    return parsed;
  } catch {
    return parseConfig(null);
  }
}

function viewMessage(surface: SpaceSurfaceView, state: "ready"): Record<string, unknown> {
  return {
    source: "dsh-spaces-view",
    serviceEpoch: surface.serviceEpoch,
    spaceId: surface.spaceId,
    generation: surface.generation,
    channel: surface.channel,
    state,
  };
}

function postReady(surface: SpaceSurfaceView): void {
  if (typeof window === "undefined" || window.parent === window) return;
  window.parent.postMessage(viewMessage(surface, "ready"), surface.parentOrigin);
}

function sameIdentity(message: Record<string, unknown>, surface: SpaceSurfaceView): boolean {
  return message.serviceEpoch === surface.serviceEpoch &&
    message.spaceId === surface.spaceId &&
    message.generation === surface.generation &&
    message.channel === surface.channel;
}

function ReadySignal({ surface }: { surface: SpaceSurfaceView }): ReactElement | null {
  useEffect(() => {
    postReady(surface);
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== surface.parentOrigin) return;
      const message = event.data as Record<string, unknown> | null;
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      if (message.source !== "dsh-spaces-view-parent" || message.type !== "ping" || !sameIdentity(message, surface)) return;
      postReady(surface);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [surface]);
  return null;
}

function surfaceAccepted(state: WorkbenchState, surface: SpaceSurfaceView): boolean {
  if (state.serviceEpoch !== surface.serviceEpoch || state.managerId !== surface.spaceId) return false;
  if (state.availability === "unavailable") return false;
  const manager = state.spaces.find(space => space.id === surface.spaceId);
  return manager?.status === "running" && manager.generation === surface.generation;
}


type StandaloneFailure = {
  state: WorkbenchState | null;
  stateError: string | null;
  startupStatus: WorkbenchStartupStatus | null;
  startupError: string | null;
};

function workbenchUnhealthy(state: WorkbenchState | null): boolean {
  if (!state) return false;
  const manager = state.spaces.find(space => space.id === state.managerId);
  return state.availability === "unavailable" || manager?.status !== "running";
}

function errorText(error: unknown): string {
  if (error && typeof error === "object") {
    const row = error as { code?: unknown; message?: unknown };
    const code = typeof row.code === "string" ? row.code : null;
    const message = typeof row.message === "string" ? row.message : null;
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
  }
  return "workbench/failed";
}

function StandaloneFailurePanel({ failure }: { failure: StandaloneFailure }): ReactElement {
  const locale = resolveUiLocale();
  const stateReasons = failure.state?.reasons ?? [];
  const startupReasons = failure.startupStatus?.reasons ?? [];
  const detail = failure.startupStatus?.failure;
  const rows = [...new Set([
    failure.stateError,
    ...stateReasons,
    ...startupReasons,
    detail?.primaryReason ?? null,
    detail?.cleanupReason ? `Cleanup: ${detail.cleanupReason}` : null,
    failure.startupError,
  ].filter((row): row is string => Boolean(row)))];
  return (
    <div className="dsh-wb-boot" data-standalone-failure="true" style={{ zIndex: 20, background: "#111" }}>
      <div role="alert" style={{ maxWidth: "44rem", padding: "2rem" }}>
        <h1>{t(locale, "standalone.unavailable")}</h1>
        {rows.map((row) => <InlineError key={row} message={row} origin="standalone-startup" />)}
        {detail ? <p data-startup-failure-stage={detail.stage}>{t(locale, "standalone.stage", { stage: detail.stage })}</p> : null}
        {failure.startupStatus ? <p data-startup-phase={failure.startupStatus.phase}>{t(locale, "standalone.startupPhase", { phase: failure.startupStatus.phase })}</p> : null}
      </div>
    </div>
  );
}

function StandaloneRoot({ api, config }: { api: ReturnType<typeof createHttpWorkbenchApi>; config: StandaloneConfig }): ReactElement {
  const surface = config.surface;
  const [ready, setReady] = useState(false);
  const [observedState, setObservedState] = useState<WorkbenchState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [startup, setStartup] = useState<Pick<StandaloneFailure, "startupStatus" | "startupError">>({ startupStatus: null, startupError: null });
  const startupRead = useRef(false);
  const readStartupOnce = useCallback(() => {
    if (surface || startupRead.current) return;
    startupRead.current = true;
    void api.startupStatus().then(
      startupStatus => setStartup({ startupStatus, startupError: null }),
      error => setStartup({ startupStatus: null, startupError: errorText(error) }),
    );
  }, [api, surface]);
  const onState = useCallback((state: WorkbenchState) => {
    setObservedState(state);
    if (surface && surfaceAccepted(state, surface)) setReady(true);
    if (!surface && workbenchUnhealthy(state)) readStartupOnce();
  }, [surface, readStartupOnce]);
  const onError = useCallback((message: string) => {
    setStateError(message);
    void api.state().then(
      () => undefined,
      error => setStateError(errorText(error)),
    );
    readStartupOnce();
  }, [api, readStartupOnce]);
  const failure = !surface && (stateError !== null || workbenchUnhealthy(observedState))
    ? { state: observedState, stateError, ...startup }
    : null;
  return (
    <>
      <WorkbenchApp
        api={api}
        contained={config.contained}
        nativeSurface={config.native || config.system}
        relayServiceStop={config.native}
        surfaceView={surface ?? undefined}
        onState={onState}
        onError={onError}
      />
      {surface && ready ? <ReadySignal surface={surface} /> : null}
      {failure ? <StandaloneFailurePanel failure={failure} /> : null}
    </>
  );
}

export function mountStandaloneWorkbench(
  rootElement: HTMLElement | null = typeof document === "undefined" ? null : document.getElementById("root"),
  config: StandaloneConfig = readConfig(),
): void {
  if (!rootElement) throw new Error("The workbench root element is missing.");
  const api = createHttpWorkbenchApi();
  createRoot(rootElement).render(<StandaloneRoot api={api} config={config} />);
}

if (typeof document !== "undefined") {
  mountStandaloneWorkbench();
}
