import React, { useEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { motion } from "motion/react";
import { FadeIn, Presence, PressButton, fade } from "../../../../../src/shared/ui/motion";
import { resolveUiLocale } from "../../../../../src/shared/i18n/locale";
import { attachHostLayout } from "../host-layout";
import type { HostShellCore } from "./host-shell-core";
import { HostLoadingPill } from "./host-guide";
import { hostTexts } from "./host-texts";
import { nativeStartupLabel } from "./native-labels";
import { NativeDialog } from "./native-dialog";
import { CreationFailureDialog } from "./creation-rail";
import { SpacesRail, nativeRailCollapsedFromStorage, persistNativeRailCollapsed } from "./spaces-rail";

/** Shared host shell surface: rail, portal container, guide, confirmations and notices. */
export function HostShellView({ controller, mainLabel, mainTitle, mainGlyph, guideActions, dialogs }: {
  controller: HostShellCore;
  mainLabel: string;
  mainTitle: string;
  mainGlyph: ReactNode;
  guideActions?: ReactNode;
  dialogs?: ReactNode;
}): ReactElement {
  const ui = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const texts = hostTexts();
  const anchor = useRef<HTMLDivElement>(null), container = useRef<HTMLDivElement>(null), layout = useRef<ReturnType<typeof attachHostLayout> | null>(null);
  // CSS hide and caption offset live on this dock attribute, so first paint must match storage.
  const [railCollapsed, setRailCollapsed] = useState(() => nativeRailCollapsedFromStorage());
  useEffect(() => { persistNativeRailCollapsed(railCollapsed); }, [railCollapsed]);
  useEffect(() => {
    try { layout.current = attachHostLayout(anchor.current!); }
    catch { controller.stop(); return; }
    void controller.start(container.current!);
    return () => { controller.stop(); layout.current?.dispose(); layout.current = null; };
  }, [controller]);
  const guideVisible = ui.guide;
  useEffect(() => { layout.current?.cover(ui.selected !== "current" || guideVisible); }, [ui.selected, guideVisible]);
  return <div ref={anchor} className="dsh-host-dock dsh-ui" data-spaces-native="true" data-spaces-host-dock="true" data-spaces-host-phase={ui.phase} data-rail-collapsed={railCollapsed || undefined}>
    <SpacesRail controller={controller} mainLabel={mainLabel} mainTitle={mainTitle} mainGlyph={mainGlyph} collapsed={railCollapsed} onCollapsedChange={setRailCollapsed} />
    {ui.operationError && <div className="dsh-native-operation-error" role="alert">{ui.operationError}
      <button type="button" aria-label={texts.dismissOperationError} onClick={controller.dismissOperationError}>×</button></div>}
    <div ref={container} className="dsh-host-surface dsh-native-container" hidden={ui.selected === "current" || guideVisible} />
    {guideVisible && <Presence initial={false}>
      <motion.section
        key="dsh-native-guide"
        className="dsh-host-surface dsh-host-guide"
        aria-label={texts.guideLabel}
        initial={ui.error ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={ui.error ? { opacity: 1 } : { opacity: 0 }}
        transition={fade}
      >
        {ui.error
          ? <FadeIn as="p" appear={false} className="dsh-host-error" role="alert">{ui.error}</FadeIn>
          : <FadeIn as="p" className="dsh-host-guide-body">{ui.phase === "initialize" ? texts.guideInitBody
            : ui.phase === "start" ? texts.startBody
            : nativeStartupLabel(ui.phase, texts)
            ?? (ui.phase === "stopping" ? texts.guideStopping
            : ui.phase === "service-stopped" ? texts.guideStopped
            : texts.connecting)}</FadeIn>}
        {ui.detail ? <FadeIn as="p" appear={false} className="dsh-host-detail" data-reason="primary" aria-label={texts.failurePrimary}>{texts.failurePrimary}{"\n"}{ui.detail}</FadeIn> : null}
        {ui.failedAt ? <FadeIn as="p" appear={false} className="dsh-host-detail" data-reason="failed-at" aria-label={texts.failureTime.trimEnd()}>{texts.failureTime}{new Intl.DateTimeFormat(resolveUiLocale() === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "medium" }).format(new Date(ui.failedAt))}</FadeIn> : null}
        {ui.cleanupDetail ? <FadeIn as="p" appear={false} className="dsh-host-detail" data-reason="cleanup" aria-label={texts.failureCleanup}>{texts.failureCleanup}{"\n"}{ui.cleanupDetail}</FadeIn> : null}
        {typeof ui.instanceRetained === "boolean" ? <FadeIn as="p" appear={false} className="dsh-host-detail" data-reason="instance" aria-label={texts.failureInstance}>{texts.failureInstance}{"\n"}{ui.instanceRetained ? texts.instanceRetainedYes : texts.instanceRetainedNo}</FadeIn> : null}
        {guideActions}
        <PressButton type="button" className="dsh-host-action" onClick={controller.showCurrent}>{texts.backToMain}</PressButton>
      </motion.section>
    </Presence>}
    {dialogs}
    {ui.spaceConfirmation && <NativeDialog label={texts.confirmInterruptLabel} onCancel={controller.cancelSpaceAction}>
      <h3>{(ui.spaceConfirmation.request.action === "stop" ? texts.stopTitle : texts.restartTitle).replace("{name}", ui.inventory?.spaces.find(row => row.id === ui.spaceConfirmation?.request.spaceId)?.displayName ?? ui.spaceConfirmation.request.spaceId)}</h3>
      <p>{ui.spaceConfirmation.activity === "busy" ? texts.confirmBusyBody : texts.confirmUnknownBody}{texts.confirmInterruptTail}</p>
      <div className="dsh-native-confirm-actions"><PressButton type="button" className="dsh-host-action" onClick={controller.cancelSpaceAction}>{texts.cancel}</PressButton>
        <PressButton type="button" className="dsh-host-action danger" onClick={controller.confirmSpaceAction}>{ui.spaceConfirmation.request.action === "stop" ? texts.stopSpace : texts.restartSpace}</PressButton></div>
    </NativeDialog>}
    {ui.creationFailed && <CreationFailureDialog creation={ui.creationFailed}
      onView={() => { controller.closeCreationFailed(); controller.select("@settings"); }}
      onDismiss={() => controller.dismissCreation(ui.creationFailed!.jobId)}
      onClose={controller.closeCreationFailed} />}
    {ui.notice && <div className="dsh-native-operation-notice" role="status">{ui.notice}</div>}
    {ui.pending && <HostLoadingPill label={texts.openingSpace} />}
    {ui.operation && <HostLoadingPill label={`${ui.operation.action === "stop" ? texts.stoppingSpace : ui.operation.action === "restart" ? texts.restartingSpace : texts.opening} ${ui.inventory?.spaces.find(s => s.id === ui.operation?.spaceId)?.displayName ?? ui.operation.spaceId}`} />}
  </div>;
}
