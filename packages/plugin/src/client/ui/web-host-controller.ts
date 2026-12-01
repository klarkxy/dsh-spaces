import type { WorkbenchGuideApi } from "../../types";
import { HostShellCore } from "./host-shell-core";
import { WebPortalSurface, browserWebPortalEnvironment, type WebPortalEnvironment } from "./web-portal-surface";

export const WEB_SELECTION_DEADLINE_MS = 45_000;

/** Web main-host controller: the shared shell core driving one portal surface. */
export class WebHostController extends HostShellCore {
  private readonly portal: WebPortalSurface;
  constructor(guideApi: WorkbenchGuideApi, env: WebPortalEnvironment = browserWebPortalEnvironment()) {
    const portal = new WebPortalSurface(guideApi, env);
    super(guideApi, {
      transport: events => portal.bindEvents(events),
      launch: sink => portal.bindSink(sink),
    }, { launchStage: "launch", selectionDeadlineMs: WEB_SELECTION_DEADLINE_MS, surface: "portable-host" });
    this.portal = portal;
  }
  get phaseNeedsAction(): boolean { return this.getSnapshot().phase === "initialize" || this.getSnapshot().phase === "start"; }
  /** User-confirmed initialize/start; opens settings once the portal is ready unless a rail intent is already pending. */
  initialize = async (): Promise<void> => {
    if (!this.getSnapshot().navigationIntent) this.select("@settings");
    await this.portal.initialize();
  };
}
