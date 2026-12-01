import assert from "node:assert/strict";
import { test } from "node:test";
import { portalCsp, renderPortalPage } from "../../src/adapters/node/server/workbench-portal.ts";

const CHANNEL = "ab".repeat(16);
const AUDIENCE = { parentOrigin: "http://127.0.0.1:19786", channel: CHANNEL };

test("portal delegates clipboard-write to the same-origin workbench without a wildcard", () => {
  const html = renderPortalPage(AUDIENCE);
  assert.match(html, /frame\.allow = "clipboard-write"/);
  assert.doesNotMatch(html, /clipboard-write \*/);
  assert.doesNotMatch(html, /clipboard-read/);
});

test("portal workbench iframe is same-origin and portal CSP only frames itself", () => {
  const html = renderPortalPage(AUDIENCE);
  assert.match(html, /frame\.src = "\/workbench\/" \+ audience\.channel/);
  const csp = portalCsp(AUDIENCE);
  assert.match(csp, /frame-src 'self';/);
  assert.equal(/frame-src 'self' http/.test(csp), false);
  assert.match(csp, /frame-ancestors http:\/\/127\.0\.0\.1:19786$/);
});
