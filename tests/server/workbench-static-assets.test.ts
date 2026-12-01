import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import {
  startWorkbenchHttp,
  type WorkbenchHttpRuntime,
} from "../../src/adapters/node/server/workbench-http.ts";
import staticAssets from "../../src/shared/static-assets.json";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
});

function runtime(originOf: () => string, assets: Record<string, Buffer | null>): WorkbenchHttpRuntime {
  return {
    cookieName: () => "dsh-auth-test",
    sessionCookie: () => "session",
    sessionEquals: (value) => value === "session",
    consumeBootstrapToken: () => false,
    hostBearerEquals: () => false,
    supervisorOrigin: originOf,
    managerOrigin: () => null,
    isWorkspaceOrigin: () => false,
    dispatch: async () => ({ ok: true }),
    workbenchSurface: () => null,
    viewEntry: async () => ({ status: 404, message: "missing" }),
    mintHandoff: () => "",
    readWorkbenchAppAsset: () => null,
    readWorkbenchStaticAsset: (file) => assets[file] ?? null,
  };
}

async function serve(assets: Record<string, Buffer | null>): Promise<string> {
  let origin = "";
  const host = runtime(() => origin, assets);
  const started = await startWorkbenchHttp(host);
  closers.push(started.close);
  origin = started.origin;
  return started.origin;
}

const sample = staticAssets.files.find((file) => file.startsWith("space-avatars/"))!;
const sampleBytes = readFileSync(`resources/space-avatars/${sample.slice("space-avatars/".length).replace(/\.[a-f0-9]{12}\.webp$/, ".webp")}`);
const sampleEtag = `"${/\.([a-f0-9]{12})\.webp$/.exec(sample)![1]}"`;
const sessionHeaders = { cookie: "dsh-auth-test=session", origin: "" };

test("static assets serve immutable webp with a session, 401 without one", async () => {
  const origin = await serve({ [sample]: sampleBytes });
  const auth = { ...sessionHeaders, origin };
  const ok = await fetch(`${origin}/assets/${sample}`, { headers: auth });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/webp");
  assert.equal(ok.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal(ok.headers.get("etag"), sampleEtag);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), sampleBytes);

  const head = await fetch(`${origin}/assets/${sample}`, { method: "HEAD", headers: auth });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "image/webp");
  assert.equal(await head.text(), "");

  const anonymous = await fetch(`${origin}/assets/${sample}`, { headers: { origin } });
  assert.equal(anonymous.status, 401);

  const missing = await fetch(`${origin}/assets/space-avatars/nonexistent.000000000000.webp`, { headers: auth });
  assert.equal(missing.status, 404);

  for (const traversal of ["..%2f..%2fworkbench-app.js", "space-avatars/..%2f..%2fsecret", "../workbench-app.js"]) {
    const response = await fetch(`${origin}/assets/${traversal}`, { headers: auth });
    assert.equal(response.status, 404, traversal);
  }
});

test("matching If-None-Match answers 304 and unreadable assets answer 503", async () => {
  const origin = await serve({ [sample]: sampleBytes });
  const auth = { ...sessionHeaders, origin };
  const cached = await fetch(`${origin}/assets/${sample}`, { headers: { ...auth, "if-none-match": sampleEtag } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), "");

  const foreign = await fetch(`${origin}/assets/${sample}`, { headers: { ...auth, "if-none-match": "\"000000000000\"" } });
  assert.equal(foreign.status, 200);

  const brokenOrigin = await serve({ [sample]: null });
  const unavailable = await fetch(`${brokenOrigin}/assets/${sample}`, { headers: { ...sessionHeaders, origin: brokenOrigin } });
  assert.equal(unavailable.status, 503);
});

test("every manifest asset copied into the built payload matches its resource hash", async () => {
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  if (!existsSync("packages/supervisor/lib/assets")) {
    // The unit group can run before a distribution build; the pack preflight owns the packed check then.
    return;
  }
  for (const file of staticAssets.files) {
    for (const root of ["packages/plugin/lib/assets", "packages/supervisor/lib/assets", "packages/plugin/lib/supervisor/assets"]) {
      const copied = readFileSync(`${root}/${file}`);
      const source = file.startsWith("space-avatars/")
        ? readFileSync(`resources/space-avatars/${file.slice("space-avatars/".length).replace(/\.[a-f0-9]{12}\.webp$/, ".webp")}`)
        : readFileSync("resources/brand.webp");
      assert.deepEqual(copied, source, `${root}/${file}`);
      const digest = createHash("sha1").update(copied).digest("hex").slice(0, 12);
      assert.ok(file.includes(`.${digest}.`), `${file} name carries its SHA-1`);
    }
  }
});
