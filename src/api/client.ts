import { ProductboardApiError } from "../utils.js";
import type { PaginatedResponse } from "../types.js";
import { BASELINE_SCOPES, resolveFixedScopes, setupHint, targetScopes, UNVERIFIED_ROLE_SCOPES } from "../auth/types.js";
import { getTokenPath } from "../auth/token-store.js";
import type { AuthError, AuthResolution, PbRole } from "../auth/types.js";

const BASE_URL = "https://api.productboard.com/v2";
const MAX_RETRIES = 3;

let resolution: AuthResolution | null = null;

/**
 * Initialize the auth resolver. Must be called once at startup, before any apiRequest.
 * Idempotent — calling twice replaces the prior resolution (used in tests / rebuilds).
 */
export function setAuthResolution(r: AuthResolution): void {
  resolution = r;
}

function requireResolution(): AuthResolution {
  if (!resolution) {
    throw new Error(
      "Auth resolution not initialized. setAuthResolution() must run before apiRequest(). " +
        "This is a packaging bug — please report it."
    );
  }
  return resolution;
}

async function buildHeaders(): Promise<Record<string, string>> {
  const bearer = await requireResolution().getBearer();
  // Defense-in-depth: tokens MUST NOT contain CR/LF or leading/trailing whitespace.
  // Productboard's API echoes malformed Authorization values back in error messages,
  // which leaks credentials into logs.
  const cleanBearer = bearer.replace(/[\r\n]/g, "").trim();
  if (cleanBearer !== bearer || !cleanBearer) {
    throw new Error(
      "PRODUCTBOARD_ACCESS_TOKEN or OAuth access_token contains illegal characters (whitespace or CR/LF). " +
        "Check the value for accidentally-included label text or trailing newlines."
    );
  }
  return {
    Authorization: `Bearer ${cleanBearer}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Explain a 403 `access.missing_scope` in terms the user can act on: whether a
 * restart would request the scope, whether signing in again (or editing
 * PRODUCTBOARD_OAUTH_SCOPES) is needed, or whether their role or PAT cannot hold it.
 * `wouldUpgradeRequest`: a restart's startup upgrade would request `scope`
 * (AuthResolution.wouldUpgradeRequest). `fixedScopes`: PRODUCTBOARD_OAUTH_SCOPES is set.
 */
export function describeMissingScope(
  scope: string,
  mode: "pat" | "oauth",
  role: PbRole,
  restart: { wouldUpgradeRequest?: boolean; fixedScopes?: boolean; pendingApprovalUrl?: string | null } = {}
): string {
  if (mode === "pat") {
    // PATs are not scope-limited: a missing scope means the owner's role or
    // workspace does not allow it, so a new PAT would not help.
    return (
      `Productboard denied ${scope} for this personal access token. ` +
      `PAT access follows the token owner's role; ask a workspace admin, or switch to OAuth.` +
      setupHint()
    );
  }
  const prefix = `Productboard rejected the request: the current authorization is missing the required scope ${scope}`;
  if (restart.pendingApprovalUrl) {
    return (
      `${prefix}. A Productboard approval that adds ${scope} is waiting in your browser. ` +
      `Approve it there (if you closed the tab, open ${restart.pendingApprovalUrl}), then retry this tool call.`
    );
  }
  if (restart.wouldUpgradeRequest) {
    return `${prefix}. Restart the MCP server; it will ask you to approve ${scope} in the browser.`;
  }
  const roleCanHold = targetScopes(role, { allowDelete: true }).includes(scope);
  const unverified = UNVERIFIED_ROLE_SCOPES[role]?.includes(scope) ?? false;
  if (unverified) {
    // The stored grant is reused on restart, so new fixed scopes only take effect
    // after a fresh sign-in: tokens.json has to go.
    const resignIn = `then delete ${getTokenPath()} and restart the MCP server to sign in with those scopes.`;
    const tryIt = restart.fixedScopes
      ? `Add ${scope} to PRODUCTBOARD_OAUTH_SCOPES, ${resignIn}`
      : `To try it, set PRODUCTBOARD_OAUTH_SCOPES="${[...targetScopes(role, { allowDelete: false }), scope].join(" ")}" ` +
        `(add entities:delete notes:delete if you use deletes), ${resignIn} ` +
        `While it is set, role detection and automatic scope upgrades are off.`;
    return (
      `${prefix}. This server does not request ${scope} for the ${role} role by default, because it is not verified ` +
      `that Productboard lets that role hold it. ${tryIt} If Productboard then shows "Scopes … are not allowed for role ${role}", ` +
      `your role does not allow ${scope}: remove it from PRODUCTBOARD_OAUTH_SCOPES and restart to sign in again.`
    );
  }
  if (role !== "unknown" && !roleCanHold) {
    return (
      `Productboard rejected the request: your Productboard role (${role}) does not allow ${scope}, ` +
      `so this tool is unavailable for your account. Ask a Productboard admin if you need a role that grants it.`
    );
  }
  if (restart.fixedScopes) {
    return (
      `${prefix}. PRODUCTBOARD_OAUTH_SCOPES fixes the requested scopes. ` +
      `Add ${scope} to PRODUCTBOARD_OAUTH_SCOPES, then delete ${getTokenPath()} and restart the MCP server to sign in with those scopes.`
    );
  }
  if (role === "unknown" && !BASELINE_SCOPES.includes(scope)) {
    return (
      `Productboard rejected the request: the required scope ${scope} is missing, and your Productboard role could not be determined, ` +
      `so it is unclear whether re-authorizing would help. Ask a Productboard admin whether your role allows ${scope}.`
    );
  }
  const tickDelete = scope.endsWith(":delete")
    ? `, ticking "Allow delete operations" on the sign-in page`
    : "";
  const canHold = role === "unknown" ? "which every sign-in requests" : `which your Productboard role (${role}) can hold`;
  return (
    `${prefix}, ${canHold}, but a restart alone will not request it. ` +
    `Delete ${getTokenPath()} and restart the MCP server to sign in again${tickDelete}.`
  );
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  if (response.status === 429) {
    throw { status: 429, retryAfter: response.headers.get("Retry-After") };
  }

  if (response.status === 401) {
    throw { status: 401 };
  }

  let message = `HTTP ${response.status}`;
  let details: unknown;
  try {
    const body = await response.json();
    const first = body.errors?.[0];
    const scope =
      response.status === 403 && first?.code === "access.missing_scope"
        ? /Missing required scope (\S+)/.exec(String(first.detail ?? ""))?.[1]
        : undefined;
    if (scope) {
      const r = requireResolution();
      message = describeMissingScope(scope, r.mode, r.getRole(), {
        wouldUpgradeRequest: r.wouldUpgradeRequest(scope),
        pendingApprovalUrl: r.pendingApprovalUrl(scope),
        fixedScopes: r.mode === "oauth" && resolveFixedScopes() !== undefined,
      });
    } else if (body.errors?.length) {
      message = body.errors
        .map((e: { title?: string; detail?: string }) => e.detail || e.title)
        .join("; ");
    } else {
      message = body.message || body.error || message;
    }
    details = body;
  } catch {
    // body wasn't JSON
  }

  throw new ProductboardApiError({ status: response.status, message, details });
}

/**
 * Make an authenticated request to the Productboard V2 API. Auto-retries 429s
 * (Retry-After or exponential backoff) and, in OAuth mode, refreshes-and-retries
 * once on 401.
 */
export async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  return performRequest<T>(method, path, body);
}

async function performRequest<T>(
  method: string,
  path: string,
  body: unknown
): Promise<T> {
  const url = path.startsWith("http") ? path : `${BASE_URL}${path}`;
  let refreshed401 = false;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        method,
        headers: await buildHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      });
      return await handleResponse<T>(response);
    } catch (error: unknown) {
      // 429 — retry with Retry-After or backoff
      if (isStatusError(error, 429) && attempt < MAX_RETRIES) {
        const retryAfter = (error as { retryAfter?: string }).retryAfter;
        const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : (attempt + 1) * 2000;
        process.stderr.write(
          `[productboard-mcp] Rate limited, retrying in ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})\n`
        );
        await sleep(waitMs);
        continue;
      }

      // 401 — try reactive refresh once (OAuth) or convert to switch-to-OAuth hint (PAT)
      if (isStatusError(error, 401)) {
        if (refreshed401) {
          // We already refreshed once and still got 401 — surface as hard error.
          throw convertUnauthorizedToError();
        }
        const newBearer = await requireResolution().handleUnauthorized();
        if (newBearer === null) {
          // PAT mode (no recovery) — surface the switch hint.
          throw convertUnauthorizedToError();
        }
        // OAuth: we have a refreshed token. Retry the original request once.
        refreshed401 = true;
        continue;
      }

      throw error;
    }
  }

  throw new ProductboardApiError({
    status: 429,
    message: "Rate limit exceeded after maximum retries",
  });
}

function isStatusError(error: unknown, status: number): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "status" in error &&
    (error as { status: number }).status === status
  );
}

function convertUnauthorizedToError(): Error {
  const r = resolution;
  if (r?.mode === "pat") {
    return new ProductboardApiError({
      status: 401,
      message:
        "Productboard API rejected your PAT (HTTP 401). Possible causes:\n" +
        "  • The token was revoked (check with your PB admin).\n" +
        "  • The token was rotated and the new value is not in your env.\n\n" +
        "To switch to OAuth authentication instead:\n" +
        "  1. Unset PRODUCTBOARD_ACCESS_TOKEN in your environment / config\n" +
        "  2. Restart this MCP server\n" +
        "  3. Complete the browser-based authorization flow that opens" +
        setupHint(),
    });
  }
  return new ProductboardApiError({
    status: 401,
    message: "OAuth refresh failed twice on a request. Restart MCP to re-authorize.",
  });
}

// ── V2 pagination ──────────────────────────────────────────────────────

export async function paginatedRequest<T>(
  path: string,
  params?: Record<string, string | number | boolean | string[] | undefined>,
  limit?: number
): Promise<{ data: T[]; nextPageCursor?: string }> {
  const maxItems = limit ?? 25;
  const allItems: T[] = [];
  let lastNextUrl: string | null = null;

  const url = new URL(path.startsWith("http") ? path : `${BASE_URL}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) url.searchParams.append(key, v);
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }

  let currentUrl = url.toString();

  while (allItems.length < maxItems) {
    const response = await apiRequest<PaginatedResponse<T>>("GET", currentUrl);
    if (response.data) {
      allItems.push(...response.data);
    }

    if (!response.links?.next || allItems.length >= maxItems) {
      lastNextUrl = response.links?.next ?? null;
      break;
    }

    currentUrl = response.links.next;
  }

  const trimmed = allItems.slice(0, maxItems);

  let nextPageCursor: string | undefined;
  if (lastNextUrl && allItems.length >= maxItems) {
    try {
      const nextUrl = new URL(lastNextUrl);
      nextPageCursor = nextUrl.searchParams.get("pageCursor") || undefined;
    } catch {
      // ignore
    }
  }

  return { data: trimmed, nextPageCursor };
}
