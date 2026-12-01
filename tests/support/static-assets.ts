import { setStaticAssetResolver } from "../../src/shared/static-asset-url";

// Test stub mirroring the standalone workbench resolver. Importing this module
// installs the stub; production keeps the unset-resolver throw. When a test also
// imports the host client entry, place this import after it so the stub wins,
// or call installStubStaticAssetResolver() again after a dynamic import.
export function installStubStaticAssetResolver(): void {
  setStaticAssetResolver((file) => `/assets/${file}`);
}

installStubStaticAssetResolver();
