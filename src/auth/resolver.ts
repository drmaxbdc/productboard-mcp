import { readTokens, writeTokensAtomic } from "./token-store.js";
import { performOAuthSetup, type SetupOptions } from "./oauth-setup.js";
import { refreshIfNeeded, forceRefresh } from "./oauth-refresh.js";
import { readRegistration, registerClient, writeRegistration } from "./oauth-register.js";
import {
  createAuthError,
  decodeTokenRole,
  DEFAULT_CALLBACK_PORT,
  DEFAULT_OAUTH_CLIENT_ID,
  isAuthError,
  isMissingRequiredClientSecret,
  resolveClientSecret,
  resolveFixedScopes,
  missingScopes,
  setupHint,
  targetScopes,
  UPGRADE_RETRY_MS,
  type AuthError,
  type AuthMode,
  type AuthResolution,
  type TokenFile,
} from "./types.js";

/**
 * Parse PRODUCTBOARD_AUTH_MODE env var. Returns "auto" if unset.
 * Throws AuthError on unknown values (fast-fail at startup).
 */
export function resolveAuthMode(): AuthMode {
  const raw = process.env.PRODUCTBOARD_AUTH_MODE?.trim();
  if (!raw || raw === "auto") return "auto";
  if (raw === "oauth" || raw === "pat") return raw;
  throw createAuthError(
    "config_invalid",
    `PRODUCTBOARD_AUTH_MODE has unknown value "${raw}". Allowed: auto, oauth, pat.`,
    "set_env_var"
  );
}

/**
 * Parse and validate PRODUCTBOARD_OAUTH_CALLBACK_PORT. Defaults to DEFAULT_CALLBACK_PORT.
 * Throws AuthError if set to a non-integer or out-of-range value.
 */
export function resolveCallbackPort(): number {
  const raw = process.env.PRODUCTBOARD_OAUTH_CALLBACK_PORT?.trim();
  if (!raw) return DEFAULT_CALLBACK_PORT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw createAuthError(
      "config_invalid",
      `PRODUCTBOARD_OAUTH_CALLBACK_PORT must be an integer between 1024 and 65535, got "${raw}".`,
      "set_env_var"
    );
  }
  return n;
}

async function resolveOrRegisterClient(callbackPort: number): Promise<string> {
  // 1. Explicit override (advanced path: org pre-registered its own OAuth app)
  const override = process.env.PRODUCTBOARD_OAUTH_CLIENT_ID?.trim();
  if (override) return override;

  // 2. Already self-registered? Reuse the persisted client_id.
  const existing = await readRegistration();
  if (existing) return existing.clientId;

  // 3. Recovery path: registration.json is missing but tokens.json may carry a
  // valid clientId from a previous run (e.g., registration.json lost to a
  // Docker volume mismatch). Reuse that clientId to avoid burning a PB
  // registration quota slot AND forcing re-auth.
  const tokens = await readTokens();
  if (tokens?.clientId) {
    process.stderr.write(
      `[productboard-mcp] registration.json missing but tokens.json has clientId=${tokens.clientId}. ` +
        `Reusing existing registration (no new POST /oauth2/register).\n`
    );
    // Reconstruct registration.json so future runs skip this dance.
    try {
      await writeRegistration({
        schemaVersion: 1,
        clientId: tokens.clientId,
        clientName: "Productboard MCP (recovered)",
        redirectUri: `http://127.0.0.1:${callbackPort}/callback`,
        registeredAt: tokens.createdAt,
        issuer: tokens.issuer,
      });
    } catch (writeErr) {
      // Recovery failed — log but continue with the reused clientId.
      process.stderr.write(
        `[productboard-mcp] Could not reconstruct registration.json: ${(writeErr as Error).message}\n`
      );
    }
    return tokens.clientId;
  }

  // 4. Embedded Dr.Max default (the manual-registration fallback path used
  //    while Productboard's /oauth2/register endpoint is 404 in production).
  const PLACEHOLDER = "REPLACE_WITH_DRMAX_CLIENT_ID_FROM_PB_ADMIN_UI";
  if (DEFAULT_OAUTH_CLIENT_ID && DEFAULT_OAUTH_CLIENT_ID !== PLACEHOLDER) {
    process.stderr.write(
      `[productboard-mcp] No registration.json and no client_id override; ` +
        `using embedded Dr.Max client_id.\n`
    );
    // Persist this as the chosen client_id so the next start finds it
    // in registration.json without re-checking the embedded default.
    try {
      await writeRegistration({
        schemaVersion: 1,
        clientId: DEFAULT_OAUTH_CLIENT_ID,
        clientName: "Productboard MCP (embedded default)",
        redirectUri: `http://127.0.0.1:${callbackPort}/callback`,
        registeredAt: new Date().toISOString(),
        issuer: "https://app.productboard.com",
      });
    } catch (writeErr) {
      process.stderr.write(
        `[productboard-mcp] Could not persist embedded client_id to ` +
          `registration.json: ${(writeErr as Error).message}\n`
      );
    }
    return DEFAULT_OAUTH_CLIENT_ID;
  }

  // 5. Last resort — try fresh registerClient(). This will 404 on Productboard
  //    until the upstream endpoint is fixed; the error includes manual-registration
  //    instructions.
  process.stderr.write(
    `[productboard-mcp] No registration.json found. Self-registering OAuth public client with Productboard…\n`
  );
  const registered = await registerClient({
    callbackPort,
    clientName: "Productboard MCP",
  });
  process.stderr.write(
    `[productboard-mcp] Registered as public client_id=${registered.clientId}.\n`
  );
  return registered.clientId;
}

/** Legacy scope names that have a granular replacement; never re-requested on upgrade. */
const REPLACED_LEGACY_SCOPES: readonly string[] = ["members_pii:read"];

/**
 * Decide whether stored tokens should get one background scope upgrade at startup.
 * Returns the scopes to request when some of the role's target is missing: the
 * target first, then every other scope already granted (minus legacy names that
 * have a replacement), so an upgrade never narrows an existing grant — a working
 * 2.1.x maker token with `analytics:read` proves the maker may hold it. "Missing"
 * is computed against the target only, so extra grants never trigger a prompt.
 * Granted `:delete` scopes are not carried over when `allowDelete` is explicitly
 * false (delete scopes are requested only with the user's opt-in).
 * Returns null when:
 *   - PRODUCTBOARD_OAUTH_SCOPES is set (fixed scopes always win),
 *   - the role is contributor, unknown or viewer (nothing more can be requested),
 *   - an upgrade was attempted within UPGRADE_RETRY_MS,
 *   - nothing is missing.
 * Tokens from 2.1.x carry no `role`/`allowDelete`; the role is decoded from the
 * JWT and delete stays on when the stored grant already had a delete scope. Pure.
 */
export function shouldAttemptUpgrade(
  t: TokenFile,
  now: Date,
  fixedScopesSet: boolean
): string[] | null {
  if (fixedScopesSet) return null;
  const role = t.role ?? decodeTokenRole(t.accessToken);
  if (role !== "admin" && role !== "maker") return null;
  if (t.lastUpgradeAttemptAt !== undefined) {
    // Malformed or future timestamps (clock skew) do not throttle; the next
    // attempt rewrites the stamp, so this self-heals after one prompt.
    const elapsed = now.getTime() - new Date(t.lastUpgradeAttemptAt).getTime();
    if (elapsed >= 0 && elapsed < UPGRADE_RETRY_MS) return null;
  }
  const allowDelete = t.allowDelete ?? t.scope.includes(":delete");
  const target = targetScopes(role, { allowDelete });
  if (missingScopes(t.scope, target).length === 0) return null;
  // Delete scopes are only requested with the user's opt-in, even when granted before.
  const extras = t.scope
    .split(/\s+/)
    .filter(
      (s) =>
        s &&
        !target.includes(s) &&
        !REPLACED_LEGACY_SCOPES.includes(s) &&
        (allowDelete || !s.endsWith(":delete"))
    );
  return [...target, ...new Set(extras)];
}

/**
 * Build the AuthResolution that the rest of the codebase uses to fetch Bearer tokens.
 * Runs the priority tree once at startup. Side effects:
 *   - May validate env vars and throw AuthError synchronously.
 *   - May kick off OAuth setup as a background task (does NOT block initialize).
 */
export function createAuthResolution(): AuthResolution {
  const mode = resolveAuthMode();
  const patToken = process.env.PRODUCTBOARD_ACCESS_TOKEN?.trim();

  // PAT path: either AUTH_MODE=pat (require env var) or AUTH_MODE=auto with env var set.
  if (mode === "pat" || (mode === "auto" && patToken)) {
    if (!patToken) {
      throw createAuthError(
        "config_invalid",
        "PRODUCTBOARD_AUTH_MODE=pat requires PRODUCTBOARD_ACCESS_TOKEN to be set.",
        "set_env_var"
      );
    }
    return makePatResolution(patToken);
  }

  // OAuth path: AUTH_MODE=oauth, or AUTH_MODE=auto with no PAT env var.
  return makeOauthResolution();
}

function makePatResolution(token: string): AuthResolution {
  return {
    mode: "pat",
    async getBearer() {
      return token;
    },
    async handleUnauthorized() {
      // PAT cannot recover — the caller should propagate the 401 with a switch hint.
      return null;
    },
    getRole() {
      // A PAT carries no role claim we can rely on.
      return "unknown";
    },
    wouldUpgradeRequest() {
      // PATs have no upgrade flow.
      return false;
    },
    pendingApprovalUrl() {
      return null;
    },
  };
}

function makeOauthResolution(): AuthResolution {
  const callbackPort = resolveCallbackPort();
  const fixedScopes = resolveFixedScopes();
  const clientSecret = resolveClientSecret();

  let clientId: string | null = null;  // resolved inside the IIFE
  let tokens: TokenFile | null = null;
  let setupPromise: Promise<TokenFile | null> | null = null;
  let setupError: AuthError | null = null;
  // Bumped whenever an authorization flow swaps in a new grant (onTokens), so a
  // refresh of the previous grant that was already in flight cannot overwrite it.
  let grantGeneration = 0;
  // Scopes requested by a browser approval that is in flight for a session that
  // already works (startup upgrade or role step); null otherwise.
  let approvalPending: readonly string[] | null = null;
  const onApprovalPending = (scopes: readonly string[] | null): void => {
    approvalPending = scopes;
  };

  // Synchronously schedule the load-or-setup work. We don't await here so
  // the MCP initialize handshake can complete fast.
  void (async () => {
    try {
      // Resolve (or self-register) the OAuth client_id before any token work.
      clientId = await resolveOrRegisterClient(callbackPort);

      // No usable credentials for a confidential client — record the error and
      // stop. Deliberately NOT thrown synchronously from createAuthResolution():
      // index.ts would catch it and process.exit(1), so the user would see only
      // "productboard failed to connect" with no remediation text. Recording it
      // here lets the server start and the first tool call report the reason.
      if (isMissingRequiredClientSecret(clientId, clientSecret)) {
        setupError = createAuthError(
          "config_invalid",
          `Productboard sign-in is not configured: PRODUCTBOARD_OAUTH_CLIENT_SECRET is ` +
            `missing or empty. This server is using the organization's registered ` +
            `Productboard OAuth app, which requires a client secret. No browser window ` +
            `was opened because the sign-in could not have succeeded.${setupHint()}`,
          "set_env_var"
        );
        return;
      }

      const loaded = await readTokens();
      if (loaded) {
        // If client_id changed (override added/removed/different app/re-registered), invalidate.
        if (loaded.clientId !== clientId) {
          process.stderr.write(
            `[productboard-mcp] tokens.json client_id mismatch (file: ${loaded.clientId}, expected: ${clientId}). Triggering fresh OAuth setup.\n`
          );
          await beginSetup();
          return;
        }
        const upgradeScopes = shouldAttemptUpgrade(loaded, new Date(), fixedScopes !== undefined);
        if (!upgradeScopes) {
          tokens = loaded;
          return;
        }
        // Stamp the attempt on disk BEFORE opening the browser, so a crash or an
        // ignored tab still throttles the next start. Done before publishing the
        // tokens in memory so a concurrent refresh (which re-reads tokens.json)
        // cannot persist a copy without the stamp.
        const stamped: TokenFile = { ...loaded, lastUpgradeAttemptAt: new Date().toISOString() };
        try {
          await writeTokensAtomic(stamped);
        } catch (writeErr) {
          tokens = loaded;
          process.stderr.write(
            `[productboard-mcp] Skipping scope upgrade: could not record the attempt in tokens.json: ` +
              `${(writeErr as Error).message}\n`
          );
          return;
        }
        tokens = stamped;
        startUpgrade(stamped, upgradeScopes);
        return;
      }
      await beginSetup();
    } catch (err) {
      setupError = toAuthError(err);
    }
  })();

  /**
   * Background scope upgrade for an existing session. Never touches setupError:
   * the current tokens keep working, and failures only go to stderr.
   */
  function startUpgrade(base: TokenFile, scopes: string[]): void {
    const role = base.role ?? decodeTokenRole(base.accessToken);
    process.stderr.write(
      `[productboard-mcp] Stored OAuth grant is missing scopes for role=${role}. ` +
        `Opening the browser once to request them; existing access keeps working meanwhile.\n`
    );
    const opts: SetupOptions = {
      clientId: clientId!,
      clientSecret,
      callbackPort,
      upgradeOnly: { scopes, grantedScope: base.scope, role, currentAccessToken: base.accessToken },
      onApprovalPending,
      onTokens: (t) => {
        // performOAuthSetup has already persisted `t`. Carry over the throttle stamp
        // (so a partial grant is not re-prompted on every start) and the original
        // createdAt, then swap the upgraded tokens in.
        const merged: TokenFile = {
          ...t,
          createdAt: base.createdAt,
          lastUpgradeAttemptAt: base.lastUpgradeAttemptAt,
        };
        const lost = missingScopes(t.scope, base.scope.split(/\s+/).filter((s) => s && !REPLACED_LEGACY_SCOPES.includes(s)));
        if (lost.length > 0) {
          process.stderr.write(
            `[productboard-mcp] Warning: the upgraded grant lacks scopes the previous one had: ${lost.join(" ")}.\n`
          );
        }
        tokens = merged;
        grantGeneration++;
        void persistQuietly(merged);
      },
    };
    // A null result (timeout, refusal, port busy) is already logged by
    // performOAuthSetup; the existing tokens simply stay in place.
    void performOAuthSetup(opts).catch(
      (err: unknown) => {
        // upgradeOnly never rejects by contract; defensive only.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[productboard-mcp] Scope upgrade failed: ${message}\n`);
      }
    );
  }

  async function persistQuietly(t: TokenFile): Promise<void> {
    try {
      await writeTokensAtomic(t);
    } catch (writeErr) {
      process.stderr.write(
        `[productboard-mcp] Could not persist tokens: ${(writeErr as Error).message}\n`
      );
    }
  }

  /**
   * Apply a refresh result unless a new grant was swapped in (background upgrade
   * or setup step 2) while the refresh was in flight. In that case the newer grant
   * wins, in memory and on disk, because the refresh may already have overwritten
   * tokens.json with the older grant.
   */
  function adoptRefreshed(generation: number, refreshed: TokenFile): TokenFile {
    if (generation !== grantGeneration && tokens) {
      void persistQuietly(tokens);
      return tokens;
    }
    tokens = refreshed;
    return refreshed;
  }

  async function beginSetup(): Promise<void> {
    if (!clientId) {
      // Defensive — should never happen because we resolve clientId before calling beginSetup.
      throw createAuthError(
        "config_invalid",
        "Internal error: clientId not resolved before OAuth setup. Restart MCP.",
        "restart_mcp"
      );
    }
    const opts: SetupOptions = {
      clientId,
      clientSecret,
      callbackPort,
      fixedScopes,
      onApprovalPending,
      // Baseline tokens become usable as soon as step 1 finishes, even while the
      // role step (step 2) is still pending in the browser.
      onTokens: (t) => {
        tokens = t;
        grantGeneration++;
      },
    };
    setupPromise = performOAuthSetup(opts);
    try {
      const result = await setupPromise;
      // onTokens has already delivered every persisted grant. Only fall back to the
      // result when it did not; otherwise the (possibly since refreshed) in-memory
      // tokens must not be replaced by the stale step result.
      if (!tokens && result) {
        tokens = result;
      } else if (!tokens) {
        // A null result is only an error when no step ever produced tokens.
        setupError = createAuthError(
          "denied",
          "OAuth setup finished without granting any tokens. Restart MCP to retry.",
          "restart_mcp"
        );
      }
    } catch (err) {
      if (tokens) {
        // An earlier step already produced a working session; keep it.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[productboard-mcp] OAuth setup ended early; keeping the tokens already granted: ${message}\n`);
      } else {
        setupError = toAuthError(err);
      }
    } finally {
      setupPromise = null;
    }
  }

  return {
    mode: "oauth",
    async getBearer() {
      if (setupError) throw setupError;

      if (!tokens) {
        // Setup still in progress (or not yet started). Return a structured "pending" error
        // so the caller knows to retry.
        throw createAuthError(
          "pending",
          `Productboard MCP is finishing OAuth setup. A browser should have opened on http://127.0.0.1:${callbackPort}/ — please complete the authorization there. The MCP server will pick up the new tokens automatically; retry this tool call in a few seconds.\n\nIf no browser opened: open the URL above manually.`,
          "manual_url_open"
        );
      }

      const generation = grantGeneration;
      return adoptRefreshed(generation, await refreshIfNeeded(tokens)).accessToken;
    },
    async handleUnauthorized() {
      if (!tokens) return null;
      try {
        const generation = grantGeneration;
        return adoptRefreshed(generation, await forceRefresh(tokens)).accessToken;
      } catch (err) {
        setupError = toAuthError(err);
        throw err;
      }
    },
    getRole() {
      return tokens?.role ?? (tokens ? decodeTokenRole(tokens.accessToken) : "unknown");
    },
    wouldUpgradeRequest(scope: string) {
      if (!tokens) return false;
      return shouldAttemptUpgrade(tokens, new Date(), fixedScopes !== undefined)?.includes(scope) ?? false;
    },
    pendingApprovalUrl(scope: string) {
      return approvalPending?.includes(scope) ? `http://127.0.0.1:${callbackPort}/` : null;
    },
  };
}

function toAuthError(err: unknown): AuthError {
  if (isAuthError(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  return createAuthError("config_invalid", `Unexpected non-AuthError thrown from auth path: ${message}`, "restart_mcp");
}
