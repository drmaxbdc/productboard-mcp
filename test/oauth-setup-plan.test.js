import { test } from "node:test";
import assert from "node:assert/strict";
import { BASELINE_SCOPES, targetScopes } from "../build/auth/types.js";
import { planNextStep } from "../build/auth/oauth-setup.js";

function fakeJwt(payload) {
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${seg({ alg: "none", typ: "JWT" })}.${seg(payload)}.sig`;
}

function tokenFile(role, scopes) {
  return {
    schemaVersion: 1,
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    accessToken: fakeJwt(role === undefined ? { sub: "u1" } : { sub: "u1", role }),
    accessTokenExpiresAt: "2026-11-24T00:00:00.000Z",
    refreshToken: "refresh",
    refreshTokenExpiresAt: "2027-05-22T00:00:00.000Z",
    scope: scopes.join(" "),
    clientId: "client",
    issuer: "https://app.productboard.com",
  };
}

test("planNextStep: contributor with baseline scope needs no second step", () => {
  assert.equal(planNextStep(tokenFile("contributor", BASELINE_SCOPES), true), null);
});

test("planNextStep: admin with baseline scope and no delete asks for write and analytics", () => {
  const next = planNextStep(tokenFile("admin", BASELINE_SCOPES), false);
  assert.ok(Array.isArray(next));
  assert.ok(next.includes("entities:write"));
  assert.ok(next.includes("analytics:read"));
  assert.ok(!next.includes("entities:delete"));
  assert.deepEqual(next, targetScopes("admin", { allowDelete: false }));
});

test("planNextStep: maker already holding the full target needs no second step", () => {
  const full = targetScopes("maker", { allowDelete: true });
  assert.equal(planNextStep(tokenFile("maker", full), true), null);
});

test("planNextStep: unknown or missing role claim needs no second step", () => {
  assert.equal(planNextStep(tokenFile("superuser", BASELINE_SCOPES), true), null);
  assert.equal(planNextStep(tokenFile(undefined, BASELINE_SCOPES), true), null);
});

test("planNextStep: viewer needs no second step", () => {
  assert.equal(planNextStep(tokenFile("viewer", ["notes:read"]), false), null);
});

test("planNextStep: maker with baseline and delete allowed asks for the delete scopes", () => {
  const next = planNextStep(tokenFile("maker", BASELINE_SCOPES), true);
  assert.deepEqual(next, targetScopes("maker", { allowDelete: true }));
  assert.ok(next.includes("notes:delete"));
  assert.ok(!next.includes("analytics:read"));
});
