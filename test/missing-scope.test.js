import { test } from "node:test";
import assert from "node:assert/strict";
import { describeMissingScope, apiRequest, setAuthResolution } from "../build/api/client.js";

test("describeMissingScope: contributor asking for analytics hears role disallows, not re-authorize", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "contributor");
  assert.match(msg, /role .*contributor.* does not allow/i);
  assert.doesNotMatch(msg, /re-?authoriz/i);
  assert.match(msg, /analytics:read/);
});

test("describeMissingScope: admin missing a scope a restart would request is told to restart the MCP server", () => {
  const msg = describeMissingScope("members:read", "oauth", "admin", { wouldUpgradeRequest: true });
  assert.match(msg, /Restart the MCP server; it will ask you to approve members:read in the browser\./);
  assert.doesNotMatch(msg, /tokens\.json/);
});

test("describeMissingScope: role can hold the scope but a restart would not request it (throttled) -> delete tokens.json", () => {
  const prev = process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH;
  process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH = "/tmp/pb-test/tokens.json";
  try {
    const msg = describeMissingScope("entities:write", "oauth", "maker", { wouldUpgradeRequest: false });
    assert.match(msg, /entities:write/);
    assert.match(msg, /Delete \/tmp\/pb-test\/tokens\.json and restart/);
    assert.doesNotMatch(msg, /Allow delete operations/);
  } finally {
    if (prev === undefined) delete process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH;
    else process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH = prev;
  }
});

test("describeMissingScope: delete scope without opt-in -> delete tokens.json and tick Allow delete operations", () => {
  const msg = describeMissingScope("notes:delete", "oauth", "admin", { wouldUpgradeRequest: false });
  assert.match(msg, /tokens\.json/);
  assert.match(msg, /restart/i);
  assert.match(msg, /"Allow delete operations"/);
});

test("describeMissingScope: fixed scopes -> add the scope to PRODUCTBOARD_OAUTH_SCOPES", () => {
  const msg = describeMissingScope("teams:read", "oauth", "admin", { fixedScopes: true });
  // The stored grant is reused on restart, so the fixed scopes need a fresh sign-in.
  assert.match(msg, /Add teams:read to PRODUCTBOARD_OAUTH_SCOPES, then delete .*tokens\.json and restart/);
});

test("describeMissingScope: fixed scopes do not hide that the role cannot hold the scope", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "contributor", { fixedScopes: true });
  assert.match(msg, /role .*contributor.* does not allow/i);
  assert.doesNotMatch(msg, /re-?authoriz/i);
});

test("describeMissingScope: PAT mode blames the personal access token", () => {
  const msg = describeMissingScope("teams:read", "pat", "unknown");
  assert.match(msg, /personal access token/i);
  assert.match(msg, /teams:read/);
  assert.match(msg, /follows the token owner's role/);
});

test("describeMissingScope: unknown OAuth role says the role could not be determined", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "unknown");
  assert.match(msg, /could not be determined/i);
});

function stubResolution(mode, role, wouldUpgrade = false, approvalUrl = null) {
  setAuthResolution({
    mode,
    getRole: () => role,
    wouldUpgradeRequest: () => wouldUpgrade,
    pendingApprovalUrl: () => approvalUrl,
    async getBearer() {
      return "test-bearer";
    },
    async handleUnauthorized() {
      return null;
    },
  });
}

function stubFetch(status, body) {
  globalThis.fetch = async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const missingScopeBody = {
  id: "abc",
  errors: [{ code: "access.missing_scope", detail: "Missing required scope analytics:read", title: "Missing Required Scope" }],
};

test("apiRequest: 403 access.missing_scope throws actionable message and keeps body as details", async () => {
  const realFetch = globalThis.fetch;
  try {
    stubResolution("oauth", "contributor");
    stubFetch(403, missingScopeBody);
    await assert.rejects(
      () => apiRequest("GET", "/analytics/x"),
      (err) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /role .*contributor.* does not allow/i);
        assert.deepEqual(err.details, missingScopeBody);
        return true;
      }
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("apiRequest: 403 access.missing_scope asks the resolution whether a restart would request the scope", async () => {
  const realFetch = globalThis.fetch;
  try {
    stubResolution("oauth", "admin", true);
    stubFetch(403, missingScopeBody);
    await assert.rejects(
      () => apiRequest("GET", "/analytics/x"),
      (err) => /Restart the MCP server; it will ask you to approve analytics:read/.test(err.message)
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("apiRequest: 403 with other error code or unparseable detail keeps generic handling", async () => {
  const realFetch = globalThis.fetch;
  try {
    stubResolution("oauth", "admin");
    stubFetch(403, { errors: [{ code: "access.forbidden", detail: "Nope" }] });
    await assert.rejects(() => apiRequest("GET", "/x"), (err) => err.message === "Nope");
    stubFetch(403, { errors: [{ code: "access.missing_scope", detail: "Scope missing" }] });
    await assert.rejects(() => apiRequest("GET", "/x"), (err) => err.message === "Scope missing");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("describeMissingScope: an approval for the scope is waiting in the browser -> approve it, not delete tokens.json", () => {
  // The startup upgrade stamps lastUpgradeAttemptAt before the browser opens, so
  // wouldUpgradeRequest is false while the approval is pending.
  const msg = describeMissingScope("members:read", "oauth", "admin", {
    wouldUpgradeRequest: false,
    pendingApprovalUrl: "http://127.0.0.1:7779/",
  });
  assert.match(msg, /approval that adds members:read is waiting in your browser/);
  assert.match(msg, /http:\/\/127\.0\.0\.1:7779\//);
  assert.match(msg, /retry this tool call/);
  assert.doesNotMatch(msg, /tokens\.json/);
  assert.doesNotMatch(msg, /Restart/);
});

test("apiRequest: 403 access.missing_scope asks the resolution whether an approval is pending", async () => {
  const realFetch = globalThis.fetch;
  try {
    stubResolution("oauth", "admin", false, "http://127.0.0.1:7779/");
    stubFetch(403, {
      errors: [{ code: "access.missing_scope", detail: "Missing required scope members:read", title: "Missing Required Scope" }],
    });
    await assert.rejects(
      () => apiRequest("GET", "/members"),
      (err) => {
        assert.match(err.message, /waiting in your browser/);
        assert.doesNotMatch(err.message, /tokens\.json/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("describeMissingScope: maker missing analytics:read is pointed to PRODUCTBOARD_OAUTH_SCOPES, not told the role forbids it", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "maker", { wouldUpgradeRequest: false });
  assert.match(msg, /not verified/);
  assert.match(
    msg,
    /PRODUCTBOARD_OAUTH_SCOPES="entities:read notes:read notes:write members:read members:pii:read teams:read entities:write analytics:read"/
  );
  assert.match(msg, /role detection and automatic scope upgrades are off/);
  assert.match(msg, /delete .*tokens\.json and restart/);
  assert.match(msg, /not allowed for role maker/);
  assert.doesNotMatch(msg, /does not allow analytics:read, so this tool is unavailable/);
});

test("describeMissingScope: maker with PRODUCTBOARD_OAUTH_SCOPES set is told to add analytics:read there", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "maker", { fixedScopes: true });
  assert.match(msg, /Add analytics:read to PRODUCTBOARD_OAUTH_SCOPES, then delete .*tokens\.json and restart/);
  assert.doesNotMatch(msg, /role detection/);
});

test("describeMissingScope: contributor with fixed scopes still hears the role does not allow analytics:read", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "contributor", { fixedScopes: true });
  assert.match(msg, /role .*contributor.* does not allow/i);
  assert.doesNotMatch(msg, /PRODUCTBOARD_OAUTH_SCOPES/);
});

test("describeMissingScope: unknown role missing a baseline scope -> delete tokens.json (every sign-in requests it)", () => {
  const msg = describeMissingScope("members:read", "oauth", "unknown", { wouldUpgradeRequest: false });
  assert.match(msg, /which every sign-in requests/);
  assert.match(msg, /tokens\.json/);
  assert.doesNotMatch(msg, /could not be determined/);
});
