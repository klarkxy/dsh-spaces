import assert from "node:assert/strict";
import test from "node:test";
import { envValue } from "../../src/adapters/node/runtime/toolchain";

// Windows worker threads copy process.env as a plain case-sensitive object, so
// a parent launched from Git Bash/MSYS can present uppercase-only keys.
test("envValue finds uppercase-only Windows names case-insensitively", () => {
  const env = { SYSTEMROOT: "C:" + String.fromCharCode(92) + "Windows" } as NodeJS.ProcessEnv;
  if (process.platform === "win32") {
    assert.equal(envValue(env, "SystemRoot"), "C:" + String.fromCharCode(92) + "Windows");
    assert.equal(envValue(env, "systemroot"), "C:" + String.fromCharCode(92) + "Windows");
  } else {
    assert.equal(envValue(env, "SystemRoot"), undefined);
  }
});

test("envValue prefers the exact-case key when present", () => {
  const env = { SystemRoot: "C:" + String.fromCharCode(92) + "exact", SYSTEMROOT: "C:" + String.fromCharCode(92) + "upper" } as NodeJS.ProcessEnv;
  assert.equal(envValue(env, "SystemRoot"), "C:" + String.fromCharCode(92) + "exact");
});

test("envValue returns undefined for absent names", () => {
  assert.equal(envValue({} as NodeJS.ProcessEnv, "SystemRoot"), undefined);
});
