import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { DESKTOP_AVATAR_URL } from "../../../../../src/shared/space-avatars";
import type { NativeHostController } from "./native-controller";
import { useServiceRestart } from "./service-restart";
import { hostTexts } from "./host-texts";
import { HostShellView } from "./host-shell-view";

/**
 * The desktop (Electron) host shell.
 *
 * The native guest lives in the container this shell renders; the container is
 * positioned by the host, so nothing here may transform, resize or re-place
 * it. The motion lives on the rail, on the guide and on the loading notice —
 * all of them siblings of the container.
 */
export function NativeHostShell({
  controller,
  onControllerChange,
}: {
  controller: NativeHostController;
  onControllerChange?: (next: NativeHostController) => void;
}): ReactElement {
  const [active, setActive] = useState(controller);
  const propRef = useRef(controller);
  const onControllerChangeRef = useRef(onControllerChange);
  onControllerChangeRef.current = onControllerChange;
  useEffect(() => {
    if (propRef.current !== controller) {
      propRef.current = controller;
      setActive(controller);
    }
  }, [controller]);
  const handleReplaced = useCallback((next: NativeHostController) => {
    setActive(next);
    onControllerChangeRef.current?.(next);
  }, []);
  return <DesktopHostShellView controller={active} onRestarted={handleReplaced} />;
}

function DesktopHostShellView({ controller, onRestarted }: { controller: NativeHostController; onRestarted: (next: NativeHostController) => void }): ReactElement | null {
  const ui = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const onRestartedRef = useRef(onRestarted);
  onRestartedRef.current = onRestarted;
  const restart = useServiceRestart(controller, onRestarted, ui.serviceStopRequest);
  const texts = hostTexts();
  useEffect(() => {
    if (controller.disposedBeforeTerminal) onRestartedRef.current(controller.recreate());
  }, [controller]);
  if (controller.disposedBeforeTerminal) return null;
  const glowSuffix = ui.hostGlow === "attention" ? ` · ${texts.attention}` : ui.hostGlow === "working" ? ` · ${texts.working}` : "";
  return <HostShellView
    controller={controller}
    mainLabel={`${texts.desktopMain}${glowSuffix}`}
    mainTitle={`${texts.desktopMainPinned}${glowSuffix}`}
    mainGlyph={<img className="dsh-wb-glyph-img" src={DESKTOP_AVATAR_URL} alt="" draggable={false} />}
    guideActions={<>
      {ui.phase === "failed" && restart.reloadAction}
      {["failed", "service-stopped"].includes(ui.phase) && restart.action}
    </>}
    dialogs={restart.dialog}
  />;
}
