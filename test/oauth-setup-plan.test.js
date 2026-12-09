import { test } from "node:test";
import assert from "node:assert/strict";
import { BASELINE_SCOPES, targetScopes } from "../build/auth/types.js";
import {
  baselineFallbackNotice,
  classifyCallback,
  describeScopes,
  planNextStep,
  renderConsentPage,
  renderRoleStepPage,
  renderUpgradePage,
} from "../build/auth/oauth-setup.js";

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

test("classifyCallback: code with the current step's state is exchanged", () => {
  assert.equal(classifyCallback(new URLSearchParams({ code: "c", state: "s2" }), "s2"), "code");
});

test("classifyCallback: error with the current step's state ends the step", () => {
  assert.equal(
    classifyCallback(new URLSearchParams({ error: "access_denied", state: "s2" }), "s2"),
    "error"
  );
});

test("classifyCallback: unknown or stale state, or missing code/state, is ignored", () => {
  // Stale step-1 state replayed during step 2.
  assert.equal(classifyCallback(new URLSearchParams({ code: "c", state: "s1" }), "s2"), "ignore");
  assert.equal(classifyCallback(new URLSearchParams({ code: "c" }), "s2"), "ignore");
  assert.equal(classifyCallback(new URLSearchParams({ state: "s2" }), "s2"), "ignore");
  assert.equal(classifyCallback(new URLSearchParams(), "s2"), "ignore");
  assert.equal(classifyCallback(new URLSearchParams({ error: "access_denied", state: "s1" }), "s2"), "ignore");
  assert.equal(classifyCallback(new URLSearchParams({ error: "access_denied" }), "s2"), "ignore");
});

test("baselineFallbackNotice: keeps the existing text without delete scopes", () => {
  const msg = baselineFallbackNotice(["entities:write"], targetScopes("maker", { allowDelete: false }));
  assert.equal(
    msg,
    "Role upgrade not completed; continuing with baseline access (missing: entities:write)."
  );
});

test("baselineFallbackNotice: delete scopes requested -> advises signing in without the delete box", () => {
  const msg = baselineFallbackNotice(
    ["entities:write", "entities:delete", "notes:delete"],
    targetScopes("maker", { allowDelete: true })
  );
  assert.equal(
    msg,
    "Role upgrade not completed; continuing with baseline access (missing: entities:write entities:delete notes:delete). " +
      'If Productboard rejected the request, sign in again without ticking "Allow delete operations" (delete tokens.json and restart).'
  );
});

const AUTH_URL = "https://app.productboard.com/oauth2/authorize?response_type=code&scope=entities%3Awrite&state=abc";

test("describeScopes: known scopes get a label with the scope name, unknown ones pass through", () => {
  assert.deepEqual(describeScopes(["teams:read", "x:y"]), ["list teams (teams:read)", "x:y"]);
});

test("renderConsentPage: warns that makers and admins approve twice and may re-enter the workspace domain", () => {
  const html = renderConsentPage(false);
  assert.match(html, /approve twice in a row/);
  assert.match(html, /workspace domain both times/);
  assert.match(html, /name="allowDelete" value="1">/);
  assert.match(renderConsentPage(true), /name="allowDelete" value="1" checked>/);
});

test("renderRoleStepPage: explains step 2, lists the extra access and links to the authorize URL (HTML-escaped)", () => {
  const html = renderRoleStepPage("admin", ["entities:write", "analytics:read"], AUTH_URL);
  assert.match(html, /Step 1 of 2 complete/);
  assert.match(html, /<strong>admin<\/strong>/);
  assert.match(html, /<li>create and edit features and other entities \(entities:write\)<\/li>/);
  assert.match(html, /<li>read member activity analytics \(analytics:read\)<\/li>/);
  assert.ok(html.includes(`href="${AUTH_URL.replaceAll("&", "&amp;")}"`));
  assert.ok(!html.includes(`href="${AUTH_URL}"`));
});

test("renderUpgradePage: lists only the scopes passed and links to the authorize URL", () => {
  const html = renderUpgradePage("maker", ["members:read"], AUTH_URL);
  assert.match(html, /needs additional access/);
  assert.match(html, /current sign-in keeps working/);
  assert.match(html, /<li>list workspace members \(members:read\)<\/li>/);
  assert.doesNotMatch(html, /entities:write/);
  assert.ok(html.includes(AUTH_URL.replaceAll("&", "&amp;")));
  assert.doesNotMatch(renderUpgradePage("unknown", ["members:read"], AUTH_URL), /<strong>unknown<\/strong>/);
});
