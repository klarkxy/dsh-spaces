import type { Context } from "@deepseek-ai/cordis";

// Cordis 4.1's FiberState is a const enum, not a runtime export.
const LOADING = 1;
const ACTIVE = 2;

export function hostScopeActive({ fiber }: Context): boolean {
  return fiber.uid !== null && (fiber.state === LOADING || fiber.state === ACTIVE);
}
