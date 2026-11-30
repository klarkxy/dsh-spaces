import React, { type ReactElement } from "react";

/**
 * The loading notice of the space dock.
 *
 * It shows a shimmer while the dock waits for the space service; the notice
 * itself is announced immediately, the shimmer is decoration.
 */
export function HostLoadingPill({ label }: { label: string }): ReactElement {
  return (
    <div className="dsh-host-loading" role="status">
      <span className="dsh-host-loading-bar" aria-hidden="true" />
      <span className="dsh-host-loading-label">{label}</span>
    </div>
  );
}
