import assert from "node:assert/strict";
import { test } from "node:test";
import { staticAssetUrl } from "../../src/shared/static-asset-url.ts";

test("staticAssetUrl throws while no resolver is installed", () => {
  assert.throws(() => staticAssetUrl("brand.000000000000.webp"), /resolver is not installed/);
});
