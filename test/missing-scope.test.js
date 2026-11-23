import { test } from "node:test";
import assert from "node:assert/strict";
import { describeMissingScope, apiRequest, setAuthResolution } from "../build/api/client.js";

test("describeMissingScope: contributor asking for analytics hears role disallows, not re-authorize", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "contributor");
  assert.match(msg, /role .*contributor.* does not allow/i);
  assert.doesNotMatch(msg, /re-?authoriz/i);
  assert.match(msg, /analytics:read/);
});

test("describeMissingScope: admin missing a requestable scope is told to restart the MCP server", () => {
  const msg = describeMissingScope("members:read", "oauth", "admin");
  assert.match(msg, /restart the MCP server/i);
  assert.match(msg, /members:read/);
});

test("describeMissingScope: PAT mode blames the personal access token", () => {
  const msg = describeMissingScope("teams:read", "pat", "unknown");
  assert.match(msg, /personal access token/i);
  assert.match(msg, /teams:read/);
});

test("describeMissingScope: unknown OAuth role says the role could not be determined", () => {
  const msg = describeMissingScope("analytics:read", "oauth", "unknown");
  assert.match(msg, /could not be determined/i);
});

function stubResolution(mode, role) {
  setAuthResolution({
    mode,
    getRole: () => role,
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
