// End-to-end tests of performOAuthSetup's local HTTP flow. The browser opener is
// replaced by no-op `open` / `xdg-open` scripts on PATH, and the Productboard
// token endpoint by a fetch stub, so no browser starts and nothing leaves the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const dir = mkdtempSync(join(tmpdir(), "pb-flow-"));
for (const name of ["open", "xdg-open"]) {
  writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, name), 0o755);
}
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH = join(dir, "tokens.json");

const { performOAuthSetup } = await import("../build/auth/oauth-setup.js");
const { BASELINE_SCOPES, PRODUCTBOARD_OAUTH_TOKEN_URL, targetScopes } = await import("../build/auth/types.js");

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeJwt(payload) {
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${seg({ alg: "none" })}.${seg(payload)}.sig`;
}

/** Wait until the local listener answers (it binds asynchronously). */
async function waitForListener(base) {
  for (let i = 0; i < 100; i++) {
    try {
      return await fetch(base, { redirect: "manual" });
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  throw new Error("listener did not come up");
}

test("upgrade mode: GET / serves the upgrade page, approval pending is reported and cleared on timeout", async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/`;
  const events = [];
  const flow = performOAuthSetup({
    clientId: "test-client",
    callbackPort: port,
    timeoutMs: 600,
    upgradeOnly: { scopes: ["entities:read", "members:read"], grantedScope: "entities:read", role: "admin" },
    onApprovalPending: (s) => events.push(s),
  });
  const res = await waitForListener(base);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /needs additional access/);
  assert.match(html, /\(members:read\)/);
  assert.doesNotMatch(html, /\(entities:read\)/, "already granted scopes are not listed");
  assert.match(html, /href="https:\/\/[^"]*oauth2\/authorize\?/);

  const stray = await fetch(`${base}callback?code=x&state=not-the-state`);
  assert.equal(stray.status, 400);
  assert.match(await stray.text(), new RegExp(`To continue, open ${base.replace(/\./g, "\\.")}`));

  assert.equal(await flow, null);
  assert.deepEqual(events, [["entities:read", "members:read"], null]);
});

test("interactive admin: step 1 redirects to a local Step 1 of 2 page, reload-safe, baseline kept on step-2 timeout", async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/`;
  const events = [];
  const persisted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) === PRODUCTBOARD_OAUTH_TOKEN_URL) {
      return new Response(
        JSON.stringify({
          access_token: fakeJwt({ role: "admin" }),
          refresh_token: "r",
          expires_in: 3600,
          refresh_token_expires_in: 86400,
          scope: BASELINE_SCOPES.join(" "),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return realFetch(url, init);
  };
  try {
    const flow = performOAuthSetup({
      clientId: "test-client",
      callbackPort: port,
      timeoutMs: 1500,
      onApprovalPending: (s) => events.push(s),
      onTokens: (t) => persisted.push(t.scope),
    });
    const consent = await waitForListener(base);
    assert.match(await consent.text(), /approve twice in a row/);

    const start = await fetch(`${base}start`, {
      method: "POST",
      body: "allowDelete=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    });
    assert.equal(start.status, 302);
    const state1 = new URL(start.headers.get("location")).searchParams.get("state");

    const cb = await fetch(`${base}callback?code=c1&state=${state1}`, { redirect: "manual" });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get("location"), "/");

    const page = await fetch(base);
    const html = await page.text();
    assert.match(html, /Step 1 of 2 complete/);
    assert.match(html, /\(entities:write\)/);
    assert.match(html, /\(notes:delete\)/);
    assert.doesNotMatch(html, /\(teams:read\)/, "baseline scopes are already granted");
    const state2 = new URL(html.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&")).searchParams.get("state");
    assert.notEqual(state2, state1);

    // Reloading the spent step-1 callback is ignored and points back to the page.
    const reload = await fetch(`${base}callback?code=c1&state=${state1}`, { redirect: "manual" });
    assert.equal(reload.status, 400);
    assert.match(await reload.text(), /To continue, open/);

    const result = await flow; // step 2 never completes -> baseline tokens
    assert.equal(result.scope, BASELINE_SCOPES.join(" "));
    assert.deepEqual(events, [targetScopes("admin", { allowDelete: true }), null]);
    assert.ok(JSON.parse(readFileSync(process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH, "utf8")).lastUpgradeAttemptAt);
    assert.deepEqual(persisted, [BASELINE_SCOPES.join(" ")]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
