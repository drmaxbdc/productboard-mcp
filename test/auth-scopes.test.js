import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASELINE_SCOPES,
  UPGRADE_RETRY_MS,
  targetScopes,
  missingScopes,
  decodeTokenRole,
} from "../build/auth/types.js";

function fakeJwt(payload) {
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${seg({ alg: "none", typ: "JWT" })}.${seg(payload)}.sig`;
}

test("BASELINE_SCOPES uses the new member/team scope names", () => {
  assert.deepEqual(
    [...BASELINE_SCOPES],
    ["entities:read", "notes:read", "notes:write", "members:read", "members:pii:read", "teams:read"]
  );
  assert.ok(!BASELINE_SCOPES.includes("members_pii:read"));
});

test("UPGRADE_RETRY_MS is seven days", () => {
  assert.equal(UPGRADE_RETRY_MS, 7 * 24 * 60 * 60 * 1000);
});

test("targetScopes: contributor gets the baseline even when delete is allowed", () => {
  assert.deepEqual(targetScopes("contributor", { allowDelete: true }), [...BASELINE_SCOPES]);
});

test("targetScopes: unknown role gets the baseline only", () => {
  assert.deepEqual(targetScopes("unknown", { allowDelete: true }), [...BASELINE_SCOPES]);
});

test("targetScopes: maker without delete has entities:write but no analytics or delete", () => {
  const s = targetScopes("maker", { allowDelete: false });
  assert.ok(s.includes("entities:write"));
  assert.ok(!s.includes("analytics:read"));
  assert.ok(!s.includes("entities:delete"));
  assert.ok(!s.includes("notes:delete"));
});

test("targetScopes: maker with delete gets both delete scopes but no analytics", () => {
  const s = targetScopes("maker", { allowDelete: true });
  assert.ok(s.includes("entities:delete"));
  assert.ok(s.includes("notes:delete"));
  assert.ok(!s.includes("analytics:read"));
});

test("targetScopes: admin with delete gets analytics and both delete scopes", () => {
  const s = targetScopes("admin", { allowDelete: true });
  assert.ok(s.includes("entities:write"));
  assert.ok(s.includes("analytics:read"));
  assert.ok(s.includes("entities:delete"));
  assert.ok(s.includes("notes:delete"));
});

test("targetScopes: admin without delete has analytics but no delete scopes", () => {
  const s = targetScopes("admin", { allowDelete: false });
  assert.ok(s.includes("analytics:read"));
  assert.ok(!s.includes("entities:delete"));
  assert.ok(!s.includes("notes:delete"));
});

test("targetScopes: viewer gets no scopes", () => {
  assert.deepEqual(targetScopes("viewer", { allowDelete: false }), []);
});

test("targetScopes: does not mutate BASELINE_SCOPES", () => {
  const before = [...BASELINE_SCOPES];
  const s = targetScopes("contributor", { allowDelete: false });
  s.push("x");
  assert.deepEqual([...BASELINE_SCOPES], before);
});

test("missingScopes: legacy members_pii:read does not satisfy the new names", () => {
  const missing = missingScopes(
    "entities:read notes:read members_pii:read",
    targetScopes("admin", { allowDelete: false })
  );
  assert.ok(missing.includes("members:read"));
  assert.ok(missing.includes("members:pii:read"));
});

test("missingScopes: follows target order and ignores extra whitespace", () => {
  assert.deepEqual(
    missingScopes("  notes:read   entities:read ", ["entities:read", "notes:write", "notes:read", "teams:read"]),
    ["notes:write", "teams:read"]
  );
});

test("missingScopes: empty when everything is granted", () => {
  assert.deepEqual(missingScopes("a b c", ["a", "c"]), []);
});

test("decodeTokenRole: reads each known role from the JWT payload", () => {
  for (const role of ["admin", "maker", "contributor", "viewer"]) {
    assert.equal(decodeTokenRole(fakeJwt({ role })), role);
  }
});

test("decodeTokenRole: non-JWT string is unknown", () => {
  assert.equal(decodeTokenRole("not-a-jwt"), "unknown");
});

test("decodeTokenRole: unexpected role value is unknown", () => {
  assert.equal(decodeTokenRole(fakeJwt({ role: "superuser" })), "unknown");
});

test("decodeTokenRole: missing role claim is unknown", () => {
  assert.equal(decodeTokenRole(fakeJwt({ sub: "u1" })), "unknown");
});

test("decodeTokenRole: non-string role claim is unknown", () => {
  assert.equal(decodeTokenRole(fakeJwt({ role: 5 })), "unknown");
});

test("decodeTokenRole: invalid JSON payload is unknown", () => {
  const bad = `h.${Buffer.from("{not json").toString("base64url")}.s`;
  assert.equal(decodeTokenRole(bad), "unknown");
});

test("decodeTokenRole: JSON payload that is not an object is unknown", () => {
  assert.equal(decodeTokenRole(fakeJwt(null)), "unknown");
  assert.equal(decodeTokenRole(fakeJwt("admin")), "unknown");
});

test("decodeTokenRole: empty string is unknown", () => {
  assert.equal(decodeTokenRole(""), "unknown");
});
