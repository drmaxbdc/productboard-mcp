// End-to-end tests of performOAuthSetup's local HTTP flow. The browser opener is
// replaced by no-op `open` / `xdg-open` scripts on PATH, and the Productboard
// token endpoint by a fetch stub, so no browser starts and nothing leaves the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";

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

function rawGet(port, path, host) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { Host: host } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

function stubTokenEndpoint(responses, delayMs = 0) {
  const realFetch = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) === PRODUCTBOARD_OAUTH_TOKEN_URL) {
      const body = responses[Math.min(n++, responses.length - 1)];
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return realFetch(url, init);
  };
  return { restore: () => (globalThis.fetch = realFetch), calls: () => n };
}

const grant = (claims, scope) => ({
  access_token: fakeJwt(claims),
  refresh_token: "r",
  expires_in: 3600,
  refresh_token_expires_in: 86400,
  scope,
});

test("listener refuses a foreign Host header (DNS-rebinding guard)", async () => {
  const port = await freePort();
  const flow = performOAuthSetup({
    clientId: "test-client",
    callbackPort: port,
    timeoutMs: 400,
    upgradeOnly: { scopes: ["members:read"], grantedScope: "", role: "admin" },
  });
  await waitForListener(`http://127.0.0.1:${port}/`);
  assert.equal(await rawGet(port, "/", `evil.example:${port}`), 400);
  assert.equal(await rawGet(port, "/", `localhost:${port}`), 200);
  assert.equal(await flow, null);
});

test("a duplicate step-1 callback during a slow exchange is ignored and does not fail the sign-in", async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/`;
  const stub = stubTokenEndpoint([grant({ role: "contributor" }, BASELINE_SCOPES.join(" "))], 150);
  try {
    const flow = performOAuthSetup({ clientId: "test-client", callbackPort: port, timeoutMs: 3000 });
    await waitForListener(base);
    const start = await fetch(`${base}start`, {
      method: "POST",
      body: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const first = fetch(`${base}callback?code=c1&state=${state}`, { redirect: "manual" });
    await new Promise((r) => setTimeout(r, 30));
    const dup = await fetch(`${base}callback?code=c1&state=${state}`, { redirect: "manual" });
    assert.equal(dup.status, 400);
    assert.equal((await first).status, 200);
    const result = await flow;
    assert.equal(result.scope, BASELINE_SCOPES.join(" "));
    assert.equal(stub.calls(), 1, "the duplicate was never exchanged");
  } finally {
    stub.restore();
  }
});

test("a step-2 grant for another workspace is refused and the step-1 session is kept", async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/`;
  const stub = stubTokenEndpoint([
    grant({ role: "admin", space_id: "1", user_id: "7" }, BASELINE_SCOPES.join(" ")),
    grant({ role: "admin", space_id: "2", user_id: "7" }, targetScopes("admin", { allowDelete: false }).join(" ")),
  ]);
  try {
    const flow = performOAuthSetup({ clientId: "test-client", callbackPort: port, timeoutMs: 3000 });
    await waitForListener(base);
    const start = await fetch(`${base}start`, {
      method: "POST",
      body: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    });
    const state1 = new URL(start.headers.get("location")).searchParams.get("state");
    await fetch(`${base}callback?code=c1&state=${state1}`, { redirect: "manual" });
    const html = await (await fetch(base)).text();
    const state2 = new URL(html.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&")).searchParams.get("state");
    const cb2 = await fetch(`${base}callback?code=c2&state=${state2}`, { redirect: "manual" });
    assert.equal(cb2.status, 409);
    assert.match(await cb2.text(), /different Productboard workspace or user/);
    const result = await flow;
    assert.equal(result.scope, BASELINE_SCOPES.join(" "), "baseline session kept");
  } finally {
    stub.restore();
  }
});
