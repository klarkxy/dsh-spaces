import React, { useCallback, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { SpaceGlyph } from "../../workbench/space-glyph";
import { defaultStorage } from "../../workbench/persistence";
import { composeSpaceGlow } from "../../../../../src/shared/space-attention";
import { HostRail, HostRailButton, HostRailDivider, HostRailList } from "./host-rail";
import { NativeSpaceMenu } from "./native-space-menu";
import { CreationRailEntry } from "./creation-rail";
import { hostTexts } from "./host-texts";
import { nativeStartupLabel, nativeStatusText } from "./native-labels";
import { MAIN_HOST_IDS, type HostShellCore } from "./host-shell-core";

/** Shared layout id of the host selection pill. */
export const SPACES_RAIL_LAYOUT_ID = "dsh-native-rail-pill";
/** Windows caption rail collapse; the dock attribute must match this on first paint. */
export const NATIVE_RAIL_STORAGE_KEY = "dsh-spaces.native.rail";

export function nativeRailCollapsedFromStorage(storage = defaultStorage()): boolean {
  return storage.getItem(NATIVE_RAIL_STORAGE_KEY) === "collapsed";
}

export function persistNativeRailCollapsed(collapsed: boolean, storage = defaultStorage()): void {
  storage.setItem(NATIVE_RAIL_STORAGE_KEY, collapsed ? "collapsed" : "expanded");
}

/** The shared main-host rail: pinned host entry, spaces, creation entries, new-space and settings. */
export function SpacesRail({ controller, mainLabel, mainTitle, mainGlyph, collapsed, onCollapsedChange }: {
  controller: HostShellCore;
  mainLabel: string;
  mainTitle: string;
  mainGlyph: ReactNode;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}): ReactElement {
  const ui = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const texts = hostTexts();
  const [menu, setMenu] = useState<{ spaceId: string; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const menuSpace = ui.inventory?.spaces.find(space => space.id === menu?.spaceId);
  const railToggleLabel = collapsed ? texts.railExpand : texts.railCollapse;
  const railLocked = ui.phase === "stopping" || !!ui.operation;
  const startupLabel = nativeStartupLabel(ui.phase, texts);
  const creations = controller.visibleCreations();
  const creatingIds = new Set(creations.map(creation => creation.spaceId));
  return <>
    <button type="button" className="dsh-native-rail-toggle" aria-label={railToggleLabel} title={railToggleLabel} aria-expanded={!collapsed} onClick={() => onCollapsedChange(!collapsed)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
        <path d="M6 2.5v11" />
      </svg>
    </button>
    <HostRail label={texts.title} layoutId={SPACES_RAIL_LAYOUT_ID}>
      <HostRailButton
        layoutId={SPACES_RAIL_LAYOUT_ID}
        label={mainLabel}
        title={mainTitle}
        current={ui.selected === "current"}
        currentValue="page"
        pinned
        glow={ui.hostGlow}
        spaceId={controller.hostProfileId ?? "desktop"}
        onSelect={controller.showCurrent}
      >
        {mainGlyph}
      </HostRailButton>
      <HostRailDivider />
      <HostRailList>
        {ui.inventory?.spaces.filter(space => space.id !== ui.inventory?.managerId && !MAIN_HOST_IDS.has(space.id) && !creatingIds.has(space.id)).map(space => {
          const glow = composeSpaceGlow(space.attention, space.working);
          const glowSuffix = glow === "attention" ? ` · ${texts.attention}` : glow === "working" ? ` · ${texts.working}` : "";
          return (
            <HostRailButton
              key={space.id}
              layoutId={SPACES_RAIL_LAYOUT_ID}
              label={`${space.displayName} · ${nativeStatusText(controller.spaceStatus(space.id), texts)}${ui.operation?.spaceId === space.id ? ` · ${texts.operating}` : ""}${glowSuffix}`}
              current={ui.selected === space.id}
              currentValue="page"
              transitional={ui.pending === space.id}
              busy={ui.pending === space.id || ui.operation?.spaceId === space.id}
              disabled={!!ui.operation && ui.operation.spaceId !== space.id}
              status={controller.spaceStatus(space.id)}
              attention={space.attention}
              glow={glow}
              spaceId={space.id}
              onSelect={() => controller.select(space.id)}
              onContextMenu={event => { if (railLocked) return; event.preventDefault(); setMenu({ spaceId: space.id, x: event.clientX, y: event.clientY }); }}
              onKeyDown={event => {
                if (railLocked || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
                event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect();
                setMenu({ spaceId: space.id, x: bounds.right, y: bounds.top });
              }}
            >
              <SpaceGlyph spaceId={space.id} icon={space.icon} />
              <span className="dsh-native-space-status" data-status={controller.spaceStatus(space.id)} aria-hidden="true" />
            </HostRailButton>
          );
        })}
        {creations.map(creation => (
          <CreationRailEntry key={creation.jobId} creation={creation} layoutId={SPACES_RAIL_LAYOUT_ID} onSelect={() => controller.openCreation(creation)} />
        ))}
        <HostRailButton
          layoutId={SPACES_RAIL_LAYOUT_ID}
          label={texts.newSpace}
          title={texts.newSpace}
          disabled={railLocked}
          onSelect={controller.openCreate}
        >
          <span aria-hidden="true">＋</span>
        </HostRailButton>
      </HostRailList>
      <HostRailButton
        layoutId={SPACES_RAIL_LAYOUT_ID}
        label={ui.phase === "service-stopped" ? texts.settingsStopped : ui.phase === "failed" ? texts.settingsUnavailable : texts.settings}
        current={ui.selected === "@settings"}
        currentValue="page"
        transitional={ui.pending === "@settings"}
        busy={ui.pending === "@settings"}
        disabled={railLocked}
        onSelect={() => controller.select("@settings")}
      >
        <span aria-hidden="true">⚙</span>
        {ui.phase === "failed" && <span className="dsh-native-service-error" aria-hidden="true">!</span>}
      </HostRailButton>
      {startupLabel && <p className="dsh-native-startup-status" role="status" aria-live="polite" aria-label={startupLabel} data-startup-phase={ui.phase}>{startupLabel}</p>}
    </HostRail>
    {menu && menuSpace && <NativeSpaceMenu space={menuSpace} x={menu.x} y={menu.y} busy={!!ui.operation || ui.phase !== "ready"}
      supportsSpaceActions={controller.supportsSpaceActions}
      onClose={closeMenu} onAction={action => { closeMenu(); void controller.spaceAction(menuSpace.id, action); }}
      onSettings={() => { closeMenu(); controller.openSpaceSettings(menuSpace.id); }} />}
  </>;
}
