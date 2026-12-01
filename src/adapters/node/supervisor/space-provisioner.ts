import type { SpaceCreationRecipe } from "../products/spaces-service";

export interface SpaceProvisionInput {
  name: string;
  displayName?: string;
  icon?: string;
  base: "web";
  baseVersion?: string;
  modelSource: "main" | "local";
}

export type SpaceProvisionPhase = "create" | "view-bridge" | "models-sync";

/** Already validated entry-point data only; no authentication or plugin/start authority lives here. */
export interface SpaceProvisionerPorts {
  prepare(
    base: "web",
    baseVersion: string | undefined,
    onInstall?: (version: string) => void,
  ): Promise<SpaceCreationRecipe>;
  create(
    input: { name: string; displayName?: string },
    recipe: SpaceCreationRecipe,
  ): Promise<{ id: string }>;
  updateIcon(spaceId: string, icon: string): void;
  ensureViewBridge(spaceId: string): Promise<void>;
  syncMainModels(spaceId: string): Promise<unknown>;
  onPhase?(phase: SpaceProvisionPhase): void;
  onInstall?(version: string): void;
}

/**
 * Publish one space definition, then apply its optional metadata, bridge and
 * one-time main-model copy. The caller owns validation, locking and failure
 * reporting. Errors stop the sequence unchanged; partial spaces stay in place.
 */
export async function provisionSpace(
  input: SpaceProvisionInput,
  ports: SpaceProvisionerPorts,
): Promise<{ spaceId: string }> {
  const recipe = await ports.prepare(input.base, input.baseVersion, ports.onInstall);
  ports.onPhase?.("create");
  const spaceId = (await ports.create(
    { name: input.name, displayName: input.displayName },
    recipe,
  )).id;
  if (input.icon !== undefined) ports.updateIcon(spaceId, input.icon);
  ports.onPhase?.("view-bridge");
  await ports.ensureViewBridge(spaceId);
  if (input.modelSource === "main") {
    ports.onPhase?.("models-sync");
    await ports.syncMainModels(spaceId);
  }
  return { spaceId };
}
