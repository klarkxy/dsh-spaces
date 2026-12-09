import type { ProfileRegistry } from '../profile/profile-registry';
import type { RuntimeStore } from '../runtime/runtime-store';
import type { DiagnosticsService } from '../diagnostics/diagnostics';
import type { HomeOperationLock } from '../home/home-operation-lock';
import type { ProfileStatus } from '../../../shared/types';
import type { RuntimeLayout } from '../../../shared/runtime';
import type { WorkbenchProductObservation } from '../../../shared/workbench-product';

/** Node-only composition boundary; all paths and process authority stay here. */
export interface WorkbenchMaintenancePorts {
  home: string;
  registry: ProfileRegistry;
  lock: HomeOperationLock;
  runtimes: RuntimeStore;
  diagnostics: DiagnosticsService;
  managerId(): string | null;
  hasUnfinishedPlan?(planId: string): boolean;
  unfinishedPlanIds?(): string[];
  assertWritable(): void;
  validateSpace(spaceId: string, allowManager?: boolean): void;
  statusOf(spaceId: string): ProfileStatus;
  generationOf?(spaceId: string): number;
  ownedSpaceIds(): string[];
  /** These callbacks may only stop instances whose ownership is known. No auto force-kill. */
  stopSpace(spaceId: string): Promise<void>;
  stopAll(): Promise<void>;
  startSpace(spaceId: string): Promise<void>;
  currentRuntime(): RuntimeLayout;
  /** The host CLI that manages the Home; ordinary spaces may pin a different runtime. */
  hostRuntime(): { bin: string; version: string } | null;
  setMaintenance(active: boolean): void;
  isCompatibleRuntime(version: string): boolean;
  observation(): WorkbenchProductObservation;
}
