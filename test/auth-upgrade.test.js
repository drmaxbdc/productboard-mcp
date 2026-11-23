import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldAttemptUpgrade } from "../build/auth/resolver.js";
import { BASELINE_SCOPES, targetScopes, UPGRADE_RETRY_MS } from "../build/auth/types.js";

function fakeJwt(payload) {
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${seg({ alg: "none", typ: "JWT" })}.${seg(payload)}.sig`;
}

// The 2.1.x `full` preset, as stored in tokens.json by older releases.
const LEGACY_FULL_SCOPE = [
  "entities:read",
  "entities:write",
  "entities:delete",
  "notes:read",
  "notes:write",
  "notes:delete",
  "analytics:read",
  "members_pii:read",
].join(" ");

const NOW = new Date("2026-11-23T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function tokenFile(overrides) {
  return {
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    accessToken: fakeJwt({ role: "admin" }),
    accessTokenExpiresAt: "2026-11-23T13:00:00.000Z",
    refreshToken: "refresh",
    refreshTokenExpiresAt: "2026-12-23T00:00:00.000Z",
    scope: LEGACY_FULL_SCOPE,
    clientId: "client",
    issuer: "https://app.productboard.com",
    ...overrides,
  };
}

test("shouldAttemptUpgrade: legacy 2.1.x admin token gets the admin target incl. delete", () => {
  const scopes = shouldAttemptUpgrade(tokenFile({}), NOW, false);
  assert.ok(Array.isArray(scopes));
  assert.ok(scopes.includes("members:read"));
  assert.ok(scopes.includes("entities:delete"));
  assert.ok(scopes.includes("notes:delete"));
  assert.ok(scopes.includes("analytics:read"));
  assert.ok(!scopes.includes("members_pii:read"));
});

test("shouldAttemptUpgrade: attempt one day ago is throttled", () => {
  const t = tokenFile({ lastUpgradeAttemptAt: new Date(NOW.getTime() - DAY_MS).toISOString() });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});

test("shouldAttemptUpgrade: attempt older than the retry window is not throttled", () => {
  const t = tokenFile({
    lastUpgradeAttemptAt: new Date(NOW.getTime() - UPGRADE_RETRY_MS - 1000).toISOString(),
  });
  assert.ok(Array.isArray(shouldAttemptUpgrade(t, NOW, false)));
});

test("shouldAttemptUpgrade: malformed lastUpgradeAttemptAt is treated as not throttled", () => {
  const t = tokenFile({ lastUpgradeAttemptAt: "not-a-date" });
  assert.ok(Array.isArray(shouldAttemptUpgrade(t, NOW, false)));
});

test("shouldAttemptUpgrade: lastUpgradeAttemptAt in the future (clock skew) is not throttled", () => {
  const t = tokenFile({ lastUpgradeAttemptAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString() });
  assert.ok(Array.isArray(shouldAttemptUpgrade(t, NOW, false)));
});

test("shouldAttemptUpgrade: PRODUCTBOARD_OAUTH_SCOPES set skips the upgrade", () => {
  assert.equal(shouldAttemptUpgrade(tokenFile({}), NOW, true), null);
});

test("shouldAttemptUpgrade: contributor with baseline scopes needs nothing", () => {
  const t = tokenFile({
    accessToken: fakeJwt({ role: "contributor" }),
    scope: BASELINE_SCOPES.join(" "),
  });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});

test("shouldAttemptUpgrade: contributor with legacy scopes is never upgraded", () => {
  const t = tokenFile({ accessToken: fakeJwt({ role: "contributor" }), scope: "entities:read notes:read" });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});

test("shouldAttemptUpgrade: unknown and viewer roles are never upgraded", () => {
  assert.equal(shouldAttemptUpgrade(tokenFile({ accessToken: "opaque-token" }), NOW, false), null);
  assert.equal(shouldAttemptUpgrade(tokenFile({ accessToken: fakeJwt({ role: "viewer" }) }), NOW, false), null);
});

test("shouldAttemptUpgrade: stored role wins over the JWT claim", () => {
  const t = tokenFile({ role: "contributor", scope: BASELINE_SCOPES.join(" ") });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});

test("shouldAttemptUpgrade: explicit allowDelete=false drops delete scopes from the target", () => {
  const scopes = shouldAttemptUpgrade(tokenFile({ allowDelete: false }), NOW, false);
  assert.ok(Array.isArray(scopes));
  assert.ok(scopes.includes("members:read"));
  assert.ok(!scopes.includes("entities:delete"));
  assert.ok(!scopes.includes("notes:delete"));
});

test("shouldAttemptUpgrade: legacy maker token without delete scopes keeps delete off", () => {
  const t = tokenFile({
    accessToken: fakeJwt({ role: "maker" }),
    scope: "entities:read entities:write notes:read notes:write analytics:read members_pii:read",
  });
  const scopes = shouldAttemptUpgrade(t, NOW, false);
  assert.ok(Array.isArray(scopes));
  assert.ok(scopes.includes("teams:read"));
  assert.ok(!scopes.includes("entities:delete"));
});

test("shouldAttemptUpgrade: legacy maker token keeps analytics:read and drops members_pii:read", () => {
  const t = tokenFile({
    accessToken: fakeJwt({ role: "maker" }),
    scope: "entities:read entities:write notes:read notes:write analytics:read members_pii:read",
  });
  const scopes = shouldAttemptUpgrade(t, NOW, false);
  assert.ok(Array.isArray(scopes));
  assert.ok(scopes.includes("analytics:read"));
  assert.ok(scopes.includes("members:read"));
  assert.ok(!scopes.includes("members_pii:read"));
  // Target first, then the extra granted scopes.
  const target = targetScopes("maker", { allowDelete: false });
  assert.deepEqual(scopes, [...target, "analytics:read"]);
});

test("shouldAttemptUpgrade: maker holding the target plus extras is not re-prompted", () => {
  const t = tokenFile({
    accessToken: fakeJwt({ role: "maker" }),
    allowDelete: false,
    scope: [...targetScopes("maker", { allowDelete: false }), "analytics:read"].join(" "),
  });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});

test("shouldAttemptUpgrade: admin already holding the full target needs nothing", () => {
  const t = tokenFile({
    allowDelete: true,
    scope: [...BASELINE_SCOPES, "entities:write", "analytics:read", "entities:delete", "notes:delete"].join(" "),
  });
  assert.equal(shouldAttemptUpgrade(t, NOW, false), null);
});
