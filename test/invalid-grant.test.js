// F4: a dead refresh token (invalid_grant) moves tokens.json aside, so a restart
// really starts a fresh sign-in instead of loading the same dead grant again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quarantineTokens, writeTokensAtomic } from "../build/auth/token-store.js";
import { forceRefresh } from "../build/auth/oauth-refresh.js";

function tokenFile(refreshToken) {
  return {
    schemaVersion: 1,
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    accessToken: "access",
    accessTokenExpiresAt: "2026-11-24T00:00:00.000Z",
    refreshToken,
    refreshTokenExpiresAt: "2027-05-22T00:00:00.000Z",
    scope: "notes:read",
    clientId: "client",
    issuer: "https://app.productboard.com",
  };
}

async function withTokenPath(fn) {
  const dir = await mkdtemp(join(tmpdir(), "pb-mcp-invalid-"));
  const prev = process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH;
  const path = join(dir, "tokens.json");
  process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH = path;
  try {
    await fn(path);
  } finally {
    if (prev === undefined) delete process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH;
    else process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH = prev;
  }
}

const exists = (p) => access(p).then(() => true, () => false);

test("quarantineTokens: moves tokens.json holding the dead refresh token to tokens.json.invalid", async () => {
  await withTokenPath(async (path) => {
    await writeTokensAtomic(tokenFile("dead"));
    const r = await quarantineTokens("dead");
    assert.deepEqual(r, { status: "moved", path: `${path}.invalid` });
    assert.equal(await exists(path), false);
    assert.equal(JSON.parse(await readFile(`${path}.invalid`, "utf8")).refreshToken, "dead");
  });
});

test("quarantineTokens: keeps a newer grant written by another process", async () => {
  await withTokenPath(async (path) => {
    await writeTokensAtomic(tokenFile("newer"));
    assert.deepEqual(await quarantineTokens("dead"), { status: "newer" });
    assert.equal(await exists(path), true);
  });
});

test("quarantineTokens: no tokens.json -> absent", async () => {
  await withTokenPath(async () => {
    assert.deepEqual(await quarantineTokens("dead"), { status: "absent" });
  });
});

test("forceRefresh: invalid_grant moves tokens.json aside and says where; a restart then signs in fresh", async () => {
  await withTokenPath(async (path) => {
    await writeTokensAtomic(tokenFile("dead"));
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    try {
      await assert.rejects(
        () => forceRefresh(tokenFile("dead")),
        (err) => {
          assert.match(err.message, /expired or was revoked/);
          assert.ok(err.message.includes(`moved to ${path}.invalid`), err.message);
          assert.match(err.message, /new browser sign-in starts automatically/);
          return true;
        }
      );
      assert.equal(await exists(path), false);
      assert.equal(await exists(`${path}.invalid`), true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test("forceRefresh: a 400 that is not invalid_grant (e.g. gateway HTML) keeps tokens.json in place", async () => {
  await withTokenPath(async (path) => {
    await writeTokensAtomic(tokenFile("still-valid"));
    const realFetch = globalThis.fetch;
    for (const body of ["<html>Bad Request refresh_token=secret</html>", JSON.stringify({ error: "invalid_request" })]) {
      globalThis.fetch = async () => new Response(body, { status: 400 });
      try {
        await assert.rejects(
          () => forceRefresh(tokenFile("still-valid")),
          (err) => {
            assert.match(err.message, /refresh was rejected \(HTTP 400/);
            assert.doesNotMatch(err.message, /moved to/);
            assert.doesNotMatch(err.message, /refresh_token=secret/);
            return true;
          }
        );
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(await exists(path), true);
      assert.equal(await exists(`${path}.invalid`), false);
    }
  });
});
