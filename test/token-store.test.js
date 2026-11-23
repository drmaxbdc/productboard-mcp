import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTokens, writeTokensAtomic } from "../build/auth/token-store.js";
import { readRegistration, writeRegistration } from "../build/auth/oauth-register.js";

function tokenFile(n) {
  return {
    schemaVersion: 1,
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: `2026-11-23T00:00:${String(n).padStart(2, "0")}.000Z`,
    accessToken: `access-${n}`,
    accessTokenExpiresAt: "2026-11-24T00:00:00.000Z",
    refreshToken: `refresh-${n}`,
    refreshTokenExpiresAt: "2027-05-22T00:00:00.000Z",
    scope: "notes:read",
    clientId: "client",
    issuer: "https://app.productboard.com",
  };
}

async function withTempEnv(name, fn) {
  const dir = await mkdtemp(join(tmpdir(), "pb-mcp-store-"));
  const prev = process.env[name];
  const path = join(dir, name.endsWith("TOKEN_PATH") ? "tokens.json" : "registration.json");
  process.env[name] = path;
  try {
    await fn(dir, path);
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test("writeTokensAtomic: concurrent writes all succeed, leave no tmp files, keep 0600", async () => {
  await withTempEnv("PRODUCTBOARD_OAUTH_TOKEN_PATH", async (dir, path) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeTokensAtomic(tokenFile(i))));
    const files = await readdir(dir);
    assert.deepEqual(files, ["tokens.json"]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const t = await readTokens();
    assert.match(t.accessToken, /^access-\d+$/);
  });
});

test("writeRegistration: concurrent writes all succeed and leave no tmp files", async () => {
  await withTempEnv("PRODUCTBOARD_OAUTH_REGISTRATION_PATH", async (dir, path) => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writeRegistration({
          schemaVersion: 1,
          clientId: `client-${i}`,
          clientName: "test",
          redirectUri: "http://127.0.0.1:7779/callback",
          registeredAt: "2026-11-23T00:00:00.000Z",
          issuer: "https://app.productboard.com",
        })
      )
    );
    assert.deepEqual(await readdir(dir), ["registration.json"]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.match((await readRegistration()).clientId, /^client-\d+$/);
  });
});
