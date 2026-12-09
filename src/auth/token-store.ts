import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createAuthError, type TokenFile, type AuthError } from "./types.js";

/**
 * Resolves the platform-native cache path for tokens.json.
 * Override with PRODUCTBOARD_OAUTH_TOKEN_PATH for Docker volumes, multi-tenant tests, etc.
 */
export function getTokenPath(): string {
  const override = process.env.PRODUCTBOARD_OAUTH_TOKEN_PATH;
  if (override) return override;

  const home = homedir();
  switch (process.platform) {
    case "darwin":
      return join(home, "Library", "Application Support", "productboard-mcp", "tokens.json");
    case "win32": {
      const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
      return join(appData, "productboard-mcp", "tokens.json");
    }
    default: {
      // Linux + other Unix
      const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config");
      return join(xdgConfig, "productboard-mcp", "tokens.json");
    }
  }
}

/**
 * Read tokens.json from disk. Returns null if the file does not exist,
 * is malformed, or has an unsupported schemaVersion.
 * Filesystem errors other than ENOENT throw AuthError.
 */
export async function readTokens(): Promise<TokenFile | null> {
  const path = getTokenPath();
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") return null;
    throw createAuthError("filesystem", `Cannot read ${path}: ${e.message}`, "set_env_var");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // File exists but is corrupt — treat as missing and let setup re-run.
    process.stderr.write(`[productboard-mcp] tokens.json at ${path} is malformed; ignoring.\n`);
    return null;
  }

  // Basic shape check
  const t = parsed as Partial<TokenFile>;
  if (
    t?.schemaVersion !== 1 ||
    typeof t.accessToken !== "string" ||
    typeof t.refreshToken !== "string" ||
    typeof t.accessTokenExpiresAt !== "string" ||
    typeof t.refreshTokenExpiresAt !== "string" ||
    typeof t.scope !== "string" ||
    typeof t.clientId !== "string" ||
    typeof t.createdAt !== "string" ||
    typeof t.updatedAt !== "string" ||
    typeof t.issuer !== "string"
  ) {
    process.stderr.write(`[productboard-mcp] tokens.json at ${path} has unexpected shape; ignoring.\n`);
    return null;
  }

  return t as TokenFile;
}

/**
 * Atomically replace `path` with `data` as JSON: stage to a tmp file unique to this
 * write (pid + random suffix, so concurrent writers never share one) with 0600 perms,
 * then rename(). POSIX rename is atomic — concurrent readers see either the old file
 * or the new, never partial. On failure the tmp file is removed best-effort and the
 * original error is rethrown for the caller to wrap.
 */
export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmpPath, path);
  } catch (err: unknown) {
    // Best-effort cleanup; the original error is more important and the tmp file
    // may not exist.
    try { await fs.unlink(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/** Atomically persist tokens.json with 0600 perms (see writeJsonAtomic). */
export async function writeTokensAtomic(tokens: TokenFile): Promise<void> {
  const path = getTokenPath();
  try {
    await writeJsonAtomic(path, tokens);
  } catch (err: unknown) {
    const e = err as Error;
    throw createAuthError(
      "filesystem",
      `Cannot persist tokens to ${path}: ${e.message}`,
      "set_env_var"
    );
  }
}

/**
 * Remove tokens.json (used when client_id changes invalidate the stored grant).
 * Idempotent — no error if the file is already absent.
 */
export async function deleteTokens(): Promise<void> {
  const path = getTokenPath();
  try {
    await fs.unlink(path);
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") throw e;
  }
}


export type QuarantineResult =
  | { status: "moved"; path: string }
  | { status: "absent" }
  | { status: "newer" };

/**
 * Move tokens.json aside to `<path>.invalid` after Productboard rejected its
 * refresh token (invalid_grant), so the next start runs a fresh sign-in instead
 * of loading the dead grant again. Only moves the file while it still holds
 * `deadRefreshToken`: if another process has meanwhile written a newer grant,
 * that grant is kept ("newer"). Throws on filesystem errors.
 */
export async function quarantineTokens(deadRefreshToken: string): Promise<QuarantineResult> {
  const path = getTokenPath();
  const onDisk = await readTokens();
  if (!onDisk) return { status: "absent" };
  if (onDisk.refreshToken !== deadRefreshToken) return { status: "newer" };
  const target = `${path}.invalid`;
  await fs.rename(path, target);
  // Another process may have renamed a newer grant into place between the read
  // and the rename. If what was moved is not the dead grant, put it back.
  let movedRefreshToken: unknown;
  try {
    movedRefreshToken = (JSON.parse(await fs.readFile(target, "utf8")) as { refreshToken?: unknown }).refreshToken;
  } catch {
    movedRefreshToken = deadRefreshToken; // unreadable: nothing better to restore
  }
  if (movedRefreshToken !== deadRefreshToken) {
    try {
      // Both refuse to overwrite: if a tokens.json exists again, keep that one.
      try {
        await fs.link(target, path);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw err;
        // Filesystems without hard links (FAT, some network or container volumes).
        await fs.copyFile(target, path, fsConstants.COPYFILE_EXCL);
      }
      await fs.unlink(target);
    } catch { /* tokens.json was recreated meanwhile; leave both */ }
    return { status: "newer" };
  }
  return { status: "moved", path: target };
}
