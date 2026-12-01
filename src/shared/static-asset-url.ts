/**
 * Resolver for the immutable static image assets shipped with the plugin.
 * Each host environment installs exactly one resolver at startup: the DSH
 * host client resolves through the host package-asset route, the standalone
 * workbench through the Supervisor `/assets/` route, and tests through their
 * own stub. With no resolver installed every lookup throws — there is no
 * silent default.
 */
let resolver: ((file: string) => string) | null = null;

export function setStaticAssetResolver(resolve: (file: string) => string): void {
  resolver = resolve;
}

export function staticAssetUrl(file: string): string {
  if (!resolver) throw new Error("static asset resolver is not installed");
  return resolver(file);
}
