import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { writeTokensAtomic } from "./token-store.js";
import {
  BASELINE_SCOPES,
  createAuthError,
  decodeTokenRole,
  DEFAULT_CALLBACK_PORT,
  describeTokenExchangeFailure,
  missingScopes,
  PRODUCTBOARD_OAUTH_AUTHORIZE_URL,
  PRODUCTBOARD_OAUTH_ISSUER,
  PRODUCTBOARD_OAUTH_TOKEN_URL,
  sameIdentity,
  SETUP_TIMEOUT_MS,
  targetScopes,
  type AuthError,
  type PbRole,
  type TokenFile,
} from "./types.js";

export interface SetupOptions {
  clientId: string;
  /**
   * Confidential-client secret, included in token exchange when set. Required by
   * Productboard for any app registered manually via the admin UI (which always
   * issues a client_secret). Omitted from the request body when undefined so the
   * PKCE-only flow still works for true Public Clients.
   */
  clientSecret?: string;
  callbackPort?: number;
  /**
   * If provided, the consent page is skipped and these scopes are requested verbatim.
   * Sourced from PRODUCTBOARD_OAUTH_SCOPES env var (space-separated). Disables the
   * role-based second authorization step.
   */
  fixedScopes?: string[];
  timeoutMs?: number;
  /** Initial state of the "Allow delete operations" checkbox on the consent page. */
  allowDeleteDefault?: boolean;
  /** Called after every successful token persist (each authorization step). */
  onTokens?: (t: TokenFile) => void;
  /**
   * Scope-upgrade mode for an existing session: skips the consent page and the
   * baseline step. The browser opens a local page that explains the request and
   * links to Productboard with exactly `scopes`. `grantedScope` (the current grant)
   * and `role` only shape that page. Never rejects: a timeout or failure resolves
   * with `null`.
   */
  upgradeOnly?: { scopes: string[]; grantedScope?: string; role?: PbRole; currentAccessToken?: string };
  /**
   * Called with the requested scopes when a browser approval starts that extends a
   * session which already works (the startup upgrade, or the role step after
   * step 1), and with `null` once the flow settles. Lets the resolver tell a 403
   * caller that the missing scope is waiting for approval.
   */
  onApprovalPending?: (scopes: readonly string[] | null) => void;
}

const SCOPE_LABELS: Record<string, string> = {
  "entities:read": "read features and other entities",
  "entities:write": "create and edit features and other entities",
  "entities:delete": "delete features and other entities",
  "notes:read": "read feedback",
  "notes:write": "create and edit feedback, add comments",
  "notes:delete": "delete feedback",
  "analytics:read": "read member activity analytics",
  "members:read": "list workspace members",
  "members:pii:read": "see member names and emails",
  "teams:read": "list teams",
};

/** Human-readable list items for scopes, e.g. "list teams (teams:read)". Pure. */
export function describeScopes(scopes: readonly string[]): string[] {
  return scopes.map((s) => (SCOPE_LABELS[s] ? `${SCOPE_LABELS[s]} (${s})` : s));
}

/**
 * Decide whether a second authorization is needed after `granted` was issued.
 * Returns the role's full target scope list when some of it is missing, or null
 * when nothing more can be requested (contributor, unknown or viewer role, or the
 * target is already granted). Pure.
 */
export function planNextStep(granted: TokenFile, allowDelete: boolean): string[] | null {
  const role = decodeTokenRole(granted.accessToken);
  if (role !== "admin" && role !== "maker") return null;
  const target = targetScopes(role, { allowDelete });
  return missingScopes(granted.scope, target).length > 0 ? target : null;
}

/**
 * Decide what a local `/callback` request means for the pending step:
 *   - "code":   carries the current step's state and a code → exchange it,
 *   - "error":  carries the current step's state and a Productboard `error` → end the step,
 *   - "ignore": no state, a state of no pending step (e.g. a stale step-1 link during
 *               step 2), or no code → answer 400 and keep waiting.
 * Pure.
 */
export function classifyCallback(
  params: URLSearchParams,
  currentState: string
): "code" | "error" | "ignore" {
  const state = params.get("state");
  if (!state || state !== currentState) return "ignore";
  if (params.get("error")) return "error";
  return params.get("code") ? "code" : "ignore";
}

/** One authorization round trip to Productboard, with its own PKCE verifier and state. */
interface AuthStep {
  scopes: string[];
  codeVerifier: string;
  codeChallenge: string;
  state: string;
  /** Set once a callback for this step is being exchanged; duplicates are then ignored. */
  consumed?: boolean;
}

function createStep(scopes: readonly string[]): AuthStep {
  const codeVerifier = generatePkceVerifier();
  return {
    scopes: [...scopes],
    codeVerifier,
    codeChallenge: base64UrlSha256(codeVerifier),
    state: randomBytes(24).toString("base64url"),
  };
}

/**
 * interactive: consent page → baseline step → optional role step.
 * fixed:       PRODUCTBOARD_OAUTH_SCOPES verbatim, single step.
 * upgrade:     upgradeOnly.scopes, single step, never rejects.
 */
type FlowMode = "interactive" | "fixed" | "upgrade";

/**
 * Run the OAuth setup flow: bind a local listener, open the user's browser to the
 * consent page (or directly to PB in fixed/upgrade mode), exchange each returned
 * code for tokens, persist them, return the final tokens.
 *
 * In interactive mode the first authorization requests BASELINE_SCOPES (which
 * every supported role may hold). If the token's role is maker or admin, the
 * callback immediately redirects to a second authorization for the role's full
 * scopes. Step-1 tokens are persisted and reported via onTokens before step 2
 * starts, so an abandoned step 2 still leaves a working session; the flow then
 * resolves with the step-1 tokens on timeout.
 *
 * Throws AuthError if the flow cannot complete (except in upgrade mode, which
 * resolves null instead).
 */
export async function performOAuthSetup(opts: SetupOptions): Promise<TokenFile | null> {
  const port = opts.callbackPort ?? DEFAULT_CALLBACK_PORT;
  const timeoutMs = opts.timeoutMs ?? SETUP_TIMEOUT_MS;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const mode: FlowMode = opts.upgradeOnly ? "upgrade" : opts.fixedScopes ? "fixed" : "interactive";
  const firstScopes =
    mode === "upgrade"
      ? opts.upgradeOnly!.scopes
      : mode === "fixed"
        ? opts.fixedScopes!
        : BASELINE_SCOPES;

  // Build a promise that resolves with the TokenFile (or null) or rejects with AuthError.
  // The HTTP listener and the timeout settle it through ctx.succeed / ctx.fail.
  let resolveFlow!: (tokens: TokenFile | null) => void;
  let rejectFlow!: (err: AuthError) => void;
  const flowPromise = new Promise<TokenFile | null>((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });

  let timeoutHandle: NodeJS.Timeout | undefined;
  const armTimeout = (): void => {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    timeoutHandle = setTimeout(() => onTimeout(ctx, timeoutMs), timeoutMs);
  };

  const ctx: FlowContext = {
    mode,
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    redirectUri,
    allowDelete:
      mode === "interactive" ? opts.allowDeleteDefault === true : hasDeleteScope(firstScopes),
    allowDeleteDefault: opts.allowDeleteDefault === true,
    step: createStep(firstScopes),
    stepNumber: 1,
    lastTokens: null,
    settled: false,
    onTokens: opts.onTokens,
    succeed(tokens) {
      if (ctx.settled) return;
      ctx.settled = true;
      resolveFlow(tokens);
    },
    fail(err) {
      if (ctx.settled) return;
      ctx.settled = true;
      if (ctx.mode === "upgrade") {
        process.stderr.write(`[productboard-mcp] Scope upgrade not completed: ${err.message}\n`);
        resolveFlow(null);
        return;
      }
      rejectFlow(err);
    },
    restartTimeout: armTimeout,
    onApprovalPending: opts.onApprovalPending,
    currentAccessToken: opts.upgradeOnly?.currentAccessToken,
  };

  const server: Server = createServer((req, res) => handleRequest(req, res, ctx));

  // Bind listener
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException;
    const bindError =
      e.code === "EADDRINUSE"
        ? createAuthError(
            "port_in_use",
            `OAuth callback port ${port} is in use. Free it or set PRODUCTBOARD_OAUTH_CALLBACK_PORT=<n> ` +
              `(and add http://127.0.0.1:<n>/callback to your PB OAuth app's redirect URIs).`,
            "set_env_var"
          )
        : createAuthError("filesystem", `Cannot bind callback listener: ${e.message}`, "set_env_var");
    if (mode === "upgrade") {
      process.stderr.write(`[productboard-mcp] Scope upgrade skipped: ${bindError.message}\n`);
      return null;
    }
    throw bindError;
  }

  // Open browser. Fixed mode goes straight to PB; interactive shows the consent page
  // and upgrade mode a local page that explains the request before linking to PB.
  if (mode === "upgrade") {
    const up = opts.upgradeOnly!;
    ctx.resumeHtml = renderUpgradePage(
      up.role ?? "unknown",
      up.grantedScope !== undefined ? missingScopes(up.grantedScope, up.scopes) : up.scopes,
      authorizeUrlForStep(ctx, ctx.step)
    );
    opts.onApprovalPending?.(up.scopes);
  }
  const initialUrl =
    mode === "fixed" ? authorizeUrlForStep(ctx, ctx.step) : `http://127.0.0.1:${port}/`;

  const browserOpened = await tryOpenBrowser(initialUrl);
  if (!browserOpened) {
    process.stderr.write(
      `[productboard-mcp] Could not auto-open browser. Open this URL manually to complete OAuth setup:\n${initialUrl}\n`
    );
  } else {
    process.stderr.write(`[productboard-mcp] Browser opened for OAuth setup: ${initialUrl}\n`);
  }

  armTimeout();

  try {
    return await flowPromise;
  } finally {
    opts.onApprovalPending?.(null);
    clearTimeout(timeoutHandle);
    // Browsers default to keep-alive on the OAuth callback. server.close() alone
    // would wait for those idle sockets to time out before emitting 'close',
    // hanging the MCP process. closeAllConnections() (Node ≥ 18.2) forces them shut.
    server.closeAllConnections();
    server.close();
  }
}

interface FlowContext {
  mode: FlowMode;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  /** Persisted into TokenFile.allowDelete; set from the consent form in interactive mode. */
  allowDelete: boolean;
  allowDeleteDefault: boolean;
  /** The only step whose state a callback may carry. Replaced when step 2 starts. */
  step: AuthStep;
  stepNumber: 1 | 2;
  /** Most recently persisted tokens (step-1 tokens while step 2 is pending). */
  lastTokens: TokenFile | null;
  settled: boolean;
  onTokens?: (t: TokenFile) => void;
  succeed: (tokens: TokenFile | null) => void;
  fail: (err: AuthError) => void;
  restartTimeout: () => void;
  onApprovalPending?: (scopes: readonly string[] | null) => void;
  /** Access token of the session an upgrade extends; the new grant must match its workspace and user. */
  currentAccessToken?: string;
  /**
   * Page served on GET / once a step that links to Productboard is waiting (role
   * step or upgrade), so a closed tab can be reopened. Unset before that.
   */
  resumeHtml?: string;
}

function hasDeleteScope(scopes: readonly string[]): boolean {
  return scopes.some((s) => s.endsWith(":delete"));
}

function authorizeUrlForStep(ctx: FlowContext, step: AuthStep): string {
  return buildAuthorizeUrl({
    clientId: ctx.clientId,
    redirectUri: ctx.redirectUri,
    scopes: step.scopes,
    state: step.state,
    codeChallenge: step.codeChallenge,
  });
}

/** True while step-1 tokens exist and the role step has not completed. */
function roleStepPending(ctx: FlowContext): boolean {
  return ctx.stepNumber === 2 && ctx.lastTokens !== null;
}

/**
 * stderr notice for a role step that did not complete. When the step requested a
 * delete scope, a likely cause is a role that may not hold it, so the notice says
 * how to sign in again without the opt-in. Pure.
 */
export function baselineFallbackNotice(missing: readonly string[], requested: readonly string[]): string {
  const base = `Role upgrade not completed; continuing with baseline access (missing: ${missing.join(" ")}).`;
  return hasDeleteScope(requested)
    ? `${base} If Productboard rejected the request, sign in again without ticking "Allow delete operations" (delete tokens.json and restart).`
    : base;
}

/**
 * End the flow with the already-persisted step-1 tokens because the role step
 * did not complete. The session keeps working with baseline access. Those tokens
 * were persisted with `lastUpgradeAttemptAt` when step 2 started, so the startup
 * upgrade does not re-prompt within UPGRADE_RETRY_MS.
 */
function finishWithBaseline(ctx: FlowContext): void {
  const missing = missingScopes(ctx.lastTokens!.scope, ctx.step.scopes);
  process.stderr.write(`[productboard-mcp] ${baselineFallbackNotice(missing, ctx.step.scopes)}\n`);
  ctx.succeed(ctx.lastTokens);
}

/**
 * Retry advice for a failed step. Only a failure that ends the flow needs a
 * restart; a failed role step or upgrade keeps the current session.
 */
function retryAdvice(ctx: FlowContext): string {
  return ctx.mode === "upgrade" || roleStepPending(ctx)
    ? "Continuing with current access."
    : "Restart MCP to retry.";
}

/**
 * Fail the current step. While the role step is pending the step-1 session is
 * kept (flow resolves with it); otherwise the flow fails with `err`.
 */
function failStep(ctx: FlowContext, err: AuthError): void {
  if (roleStepPending(ctx)) {
    process.stderr.write(`[productboard-mcp] ${err.message}\n`);
    finishWithBaseline(ctx);
    return;
  }
  ctx.fail(err);
}

function onTimeout(ctx: FlowContext, timeoutMs: number): void {
  if (ctx.settled) return;
  const minutes = Math.round(timeoutMs / 60000);
  if (ctx.mode === "upgrade") {
    process.stderr.write(
      `[productboard-mcp] Scope upgrade not completed within ${minutes} minutes; continuing with existing access.\n`
    );
    ctx.succeed(null);
    return;
  }
  if (roleStepPending(ctx)) {
    finishWithBaseline(ctx);
    return;
  }
  ctx.fail(
    createAuthError(
      "denied",
      `OAuth flow timed out after ${minutes} minutes. Restart MCP to retry. ` +
        `If Productboard showed 'Scopes … are not allowed for role …', your role is not supported by this MCP server.`,
      "restart_mcp"
    )
  );
}

function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: FlowContext): void {
  const url = new URL(req.url ?? "/", `http://127.0.0.1`);

  // DNS-rebinding guard: a page on another origin that resolves to 127.0.0.1 sends
  // its own Host. Only the loopback names this listener is reached by are served.
  const port = new URL(ctx.redirectUri).port;
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes((req.headers.host ?? "").toLowerCase())) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain");
    res.end("Unexpected Host header.");
    return;
  }
  const origin = req.headers.origin;
  if (req.method === "POST" && origin && !allowedHosts.some((h) => origin.toLowerCase() === `http://${h}`)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "text/plain");
    res.end("Cross-origin request refused.");
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    if (ctx.resumeHtml && !ctx.settled) {
      sendPage(res, 200, ctx.resumeHtml);
      return;
    }
    if (ctx.mode === "interactive") {
      serveConsentPage(res, ctx.allowDeleteDefault);
      return;
    }
  }

  if (ctx.mode === "interactive" && req.method === "POST" && url.pathname === "/start") {
    void handleStartPost(req, res, ctx);
    return;
  }

  if (req.method === "GET" && url.pathname === "/callback") {
    void handleCallback(req, res, url, ctx);
    return;
  }

  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain");
  res.end("Not found");
}

const PAGE_STYLE = `
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 560px; margin: 4em auto; padding: 0 1em; color: #222; line-height: 1.45; }
    h1 { font-size: 1.6em; margin: 0.2em 0 0.4em; }
    label { display: block; margin: 1.2em 0; }
    button, a.button { display: inline-block; background: #1f6feb; color: white; border: 0; padding: 0.8em 1.6em; border-radius: 8px; font-size: 1.1em; font-weight: 600; cursor: pointer; text-decoration: none; }
    button:hover, a.button:hover { background: #1a5fce; }
    .box { background: #eef5ff; border: 1px solid #c4dafc; border-radius: 8px; padding: 0.9em 1.1em; margin: 1.2em 0; overflow: hidden; }
    .callout { float: right; margin: 0 0 0.2em 1em; padding-left: 1em; border-left: 2px solid #c4dafc; text-align: center; color: #1f6feb; }
    .callout-label { display: block; font-size: 0.72em; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
    .callout-big { display: block; font-size: 4.4em; font-weight: 800; line-height: 1; }
    .eyebrow { color: #1a7f37; font-weight: 700; margin: 0; }
    .lead { font-size: 1.25em; margin: 0.2em 0 0.6em; }
    .small { color: #666; font-size: 0.85em; }
    .small ul { margin: 0.3em 0 0.6em; padding-left: 1.2em; }
    .note { color: #666; font-size: 0.85em; margin-top: 1.5em; }
  `;

function pageShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <style>${PAGE_STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

function sendPage(res: ServerResponse, status: number, html: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
}

function scopeList(scopes: readonly string[]): string {
  return `<ul>${describeScopes(scopes).map((d) => `<li>${escapeHtml(d)}</li>`).join("")}</ul>`;
}

/** Consent page (interactive step 1). Pure. */
export function renderConsentPage(allowDeleteDefault: boolean): string {
  return pageShell(
    "Sign in to Productboard",
    `  <h1>Sign in to Productboard</h1>
  <div class="box">
    <div class="callout"><span class="callout-label">Makers &amp; admins</span><span class="callout-big">2×</span></div>
    <p class="lead"><strong>Makers and admins approve twice in a row.</strong></p>
    <p class="small">First basic access, then the extra access your role allows. Productboard may ask for your workspace domain both times. Contributors approve once.</p>
  </div>
  <form method="POST" action="/start">
    <label>
      <input type="checkbox" name="allowDelete" value="1"${allowDeleteDefault ? " checked" : ""}>
      Allow delete operations (makers and admins only)
    </label>
    <button type="submit">Continue to Productboard →</button>
  </form>
  <p class="note">Your Productboard role is detected automatically. If Productboard shows "Scopes … are not allowed for role …", return to your MCP client — your session will continue with baseline access (read, feedback write, members and teams). Viewers are not supported.</p>`
  );
}

/** Page between step 1 and the role step: explains the second approval. Pure. */
export function renderRoleStepPage(role: PbRole, missing: readonly string[], authorizeUrl: string): string {
  return pageShell(
    "Step 1 of 2 complete",
    `  <p class="eyebrow">Step 1 of 2 complete ✓</p>
  <h1>One more approval</h1>
  <p class="lead">Your role (<strong>${escapeHtml(role)}</strong>) allows more. Approve it in Productboard.</p>
  <p><a class="button" href="${escapeHtml(authorizeUrl)}">Continue to step 2 of 2 →</a></p>
  <div class="small">
    <p>Basic access already works in your MCP client. Step 2 adds:</p>
    ${scopeList(missing)}
    <p>Productboard may ask for your workspace domain again. If you skip this step, the MCP server keeps working with basic access and asks again on the first start after 7 days.</p>
  </div>`
  );
}

/** Page opened by the startup scope upgrade. Pure. */
export function renderUpgradePage(role: PbRole, missing: readonly string[], authorizeUrl: string): string {
  const roleText = role === "unknown" ? "Your Productboard role" : `Your Productboard role (${escapeHtml(role)})`;
  return pageShell(
    "Productboard MCP needs additional access",
    `  <h1>Productboard MCP needs additional access</h1>
  <p class="lead">Approve the extra access once in Productboard. Your current sign-in keeps working.</p>
  <p><a class="button" href="${escapeHtml(authorizeUrl)}">Continue to Productboard →</a></p>
  <div class="small">
    <p>${roleText} allows access that your stored sign-in does not include (for example after an update of the MCP server):</p>
    ${scopeList(missing)}
    <p>Productboard may ask for your workspace domain. If you skip this, the MCP server keeps working with your current access and asks again on the first start after 7 days.</p>
  </div>`
  );
}

function serveConsentPage(res: ServerResponse, allowDeleteDefault: boolean): void {
  sendPage(res, 200, renderConsentPage(allowDeleteDefault));
}

async function handleStartPost(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: FlowContext
): Promise<void> {
  const body = await readRequestBody(req);
  if (ctx.settled || ctx.stepNumber !== 1 || ctx.lastTokens !== null) {
    res.statusCode = 409;
    res.setHeader("Content-Type", "text/plain");
    res.end("Sign-in is already past this step. Return to your MCP client.");
    return;
  }
  const params = new URLSearchParams(body);
  ctx.allowDelete = params.has("allowDelete");

  res.statusCode = 302;
  res.setHeader("Location", authorizeUrlForStep(ctx, ctx.step));
  res.end();
}

function sendHtml(res: ServerResponse, status: number, title: string, body: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(
    `<!doctype html><html><body style="font-family: system-ui; text-align: center; margin: 4em auto; max-width: 480px;">` +
      `<h1>${title}</h1><p>${body}</p></body></html>`
  );
}

async function handleCallback(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: FlowContext
): Promise<void> {
  if (ctx.settled) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain");
    res.end("Sign-in has already finished. Return to your MCP client.");
    return;
  }

  // A duplicate of a callback that is already being exchanged (browser retry,
  // double load) is ignored instead of failing the step with a spent code.
  const action = ctx.step.consumed ? "ignore" : classifyCallback(url.searchParams, ctx.step.state);
  if (action === "ignore") {
    // Not a response to the pending step (stale tab, replayed link, stray request).
    // Never exchanged and never fatal: the flow keeps waiting for the real callback.
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/plain");
    const resume = ctx.resumeHtml ? ` To continue, open ${new URL("/", ctx.redirectUri).href}.` : "";
    res.end(
      "This link does not match the pending Productboard authorization and was ignored. " +
        "Finish the sign-in in the most recent Productboard tab, or return to your MCP client." +
        resume
    );
    process.stderr.write(
      `[productboard-mcp] Ignored an OAuth callback that does not match the pending authorization step.\n`
    );
    return;
  }

  if (action === "error") {
    const error = url.searchParams.get("error")!;
    const description = url.searchParams.get("error_description") ?? "(no description)";
    sendHtml(
      res,
      400,
      "Authorization failed",
      `${escapeHtml(error)}: ${escapeHtml(description)}` +
        (roleStepPending(ctx)
          ? " Your session continues with the access granted in the first step. You can close this tab."
          : "")
    );
    failStep(
      ctx,
      createAuthError(
        error === "access_denied" ? "denied" : "expired",
        `Productboard returned authorization error: ${error}. ${description}. ${retryAdvice(ctx)}`,
        "restart_mcp"
      )
    );
    return;
  }

  const code = url.searchParams.get("code")!;
  ctx.step.consumed = true;

  // Exchange code for tokens. client_secret is included when present (Confidential
  // Client, the only kind PB's admin UI issues). For true Public Clients (PKCE-only,
  // future dynamic-registration path), the secret is undefined and the body omits it.
  const exchangeParams: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    client_id: ctx.clientId,
    redirect_uri: ctx.redirectUri,
    code_verifier: ctx.step.codeVerifier,
  };
  if (ctx.clientSecret) {
    exchangeParams.client_secret = ctx.clientSecret;
  }
  const exchangeBody = new URLSearchParams(exchangeParams).toString();

  let exchangeResponse: Response;
  try {
    exchangeResponse = await fetch(PRODUCTBOARD_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: exchangeBody,
    });
  } catch (netErr: unknown) {
    res.statusCode = 500;
    res.end(`Token exchange failed (network error). ${retryAdvice(ctx)}`);
    failStep(
      ctx,
      createAuthError(
        "expired",
        `Token exchange network error: ${(netErr as Error).message}`,
        "restart_mcp"
      )
    );
    return;
  }

  if (!exchangeResponse.ok) {
    // Parse OAuth standard error fields only; never log the raw body. PB normally
    // returns {"error":"...","error_description":"..."}, but if anything ever echoes
    // request params (e.g. via a gateway-layer error) the raw body could contain
    // client_secret. Same defensive posture as buildHeaders() for Bearer values.
    const rawBody = await exchangeResponse.text().catch(() => "");
    let safeDetail = "(no parsable detail)";
    let code = "";
    try {
      const parsed = JSON.parse(rawBody) as { error?: string; error_description?: string };
      code = typeof parsed.error === "string" ? parsed.error : "";
      const desc = typeof parsed.error_description === "string" ? parsed.error_description : "";
      const combined = [code, desc].filter(Boolean).join(": ");
      if (combined) safeDetail = combined;
    } catch {
      // Non-JSON body: do not log it (may contain echoed credentials). Length only.
      safeDetail = `(non-JSON body, ${rawBody.length} chars suppressed)`;
    }
    const message = describeTokenExchangeFailure(exchangeResponse.status, code, safeDetail);
    res.statusCode = 500;
    res.end("Token exchange failed. See MCP stderr for details.");
    if (!roleStepPending(ctx)) process.stderr.write(`[productboard-mcp] ${message}\n`);
    failStep(ctx, createAuthError("expired", message, "restart_mcp"));
    return;
  }

  const tokenResponse = (await exchangeResponse.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_token_expires_in: number;
    scope: string;
  };

  const role = decodeTokenRole(tokenResponse.access_token);
  process.stderr.write(
    ctx.mode === "upgrade"
      ? `[productboard-mcp] Scope upgrade granted (role=${role}).\n`
      : `[productboard-mcp] OAuth authorization step ${ctx.stepNumber} granted (role=${role}).\n`
  );

  if (role === "viewer") {
    // Viewers cannot read feedback via the API, so no tool would work. Do not persist.
    sendHtml(
      res,
      403,
      "Viewers are not supported",
      "Productboard viewers cannot use this MCP server: the role does not allow reading feedback via the API. You can close this tab."
    );
    ctx.fail(
      createAuthError(
        "denied",
        "Productboard viewers cannot use this MCP server: the role does not allow reading feedback via the API.",
        "restart_mcp"
      )
    );
    return;
  }

  // A role step or upgrade must extend the same Productboard workspace and user.
  // Productboard may ask for the workspace domain again, so another one is plausible.
  const previousToken = ctx.lastTokens?.accessToken ?? ctx.currentAccessToken;
  if (previousToken && !sameIdentity(previousToken, tokenResponse.access_token)) {
    sendHtml(
      res,
      409,
      "Different workspace or user",
      "This approval was for a different Productboard workspace or user than your current sign-in, so it was not used. Your current sign-in is kept. You can close this tab."
    );
    failStep(
      ctx,
      createAuthError(
        "denied",
        "Ignored a Productboard approval for a different workspace or user than the current sign-in; keeping the current sign-in.",
        "restart_mcp"
      )
    );
    return;
  }

  const now = new Date();
  const tokens: TokenFile = {
    schemaVersion: 1,
    createdAt: ctx.lastTokens?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
    accessToken: tokenResponse.access_token,
    accessTokenExpiresAt: new Date(now.getTime() + tokenResponse.expires_in * 1000).toISOString(),
    refreshToken: tokenResponse.refresh_token,
    refreshTokenExpiresAt: new Date(
      now.getTime() + tokenResponse.refresh_token_expires_in * 1000
    ).toISOString(),
    scope: tokenResponse.scope,
    clientId: ctx.clientId,
    issuer: PRODUCTBOARD_OAUTH_ISSUER,
    role,
    allowDelete: ctx.allowDelete,
    // Step-2 tokens keep the stamp written with the step-1 tokens (see below).
    ...(ctx.lastTokens?.lastUpgradeAttemptAt
      ? { lastUpgradeAttemptAt: ctx.lastTokens.lastUpgradeAttemptAt }
      : {}),
  };

  // Role step: only after the interactive baseline step. Fixed scopes and upgrade
  // mode are single-step by design.
  const nextScopes =
    ctx.mode === "interactive" && ctx.stepNumber === 1 ? planNextStep(tokens, ctx.allowDelete) : null;
  if (nextScopes) {
    // Stamp the role step as an upgrade attempt before it starts, like the startup
    // upgrade does: if it is rejected or abandoned, the persisted baseline tokens
    // already throttle the next startup upgrade (and refreshes carry the stamp over).
    tokens.lastUpgradeAttemptAt = now.toISOString();
  }

  try {
    await writeTokensAtomic(tokens);
  } catch (writeErr) {
    res.statusCode = 500;
    res.end("Authorization succeeded but tokens could not be persisted. See MCP stderr.");
    const msg = (writeErr as Error).message ?? String(writeErr);
    process.stderr.write(`[productboard-mcp] Token persist error: ${msg}\n`);
    failStep(ctx, createAuthError("filesystem", `Could not save tokens: ${msg}`, "restart_mcp"));
    return;
  }
  ctx.lastTokens = tokens;
  ctx.onTokens?.(tokens);

  if (nextScopes) {
    // Fresh PKCE verifier and state for step 2; the step-1 state stops being valid.
    ctx.step = createStep(nextScopes);
    ctx.stepNumber = 2;
    ctx.restartTimeout();
    process.stderr.write(`[productboard-mcp] Requesting additional access for role=${role}.\n`);
    // An explanatory page instead of a silent redirect to Productboard, so the second
    // approval does not come as a surprise. Redirect to GET / (which serves it) rather
    // than answering /callback with it: a reload of /callback would carry the spent
    // step-1 state and be ignored with a 400.
    ctx.resumeHtml = renderRoleStepPage(
      role,
      missingScopes(tokens.scope, nextScopes),
      authorizeUrlForStep(ctx, ctx.step)
    );
    ctx.onApprovalPending?.(nextScopes);
    res.statusCode = 303;
    res.setHeader("Location", "/");
    res.end();
    return;
  }

  sendHtml(res, 200, "Authorization complete ✓", "You can close this tab and return to your MCP client.");
  ctx.succeed(tokens);
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

interface AuthorizeUrlArgs {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
}

function buildAuthorizeUrl(args: AuthorizeUrlArgs): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    state: args.state,
    scope: args.scopes.join(" "),
    code_challenge: args.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${PRODUCTBOARD_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
}

function generatePkceVerifier(): string {
  // RFC 7636: 43-128 chars from [A-Z a-z 0-9 - . _ ~]. Use base64url of 32 random bytes (= 43 chars).
  return randomBytes(32).toString("base64url");
}

function base64UrlSha256(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

async function tryOpenBrowser(url: string): Promise<boolean> {
  // Pick platform-native opener. Return false if we cannot spawn it.
  let cmd: string;
  let args: string[];
  switch (process.platform) {
    case "darwin":
      cmd = "open";
      args = [url];
      break;
    case "win32":
      // 'start' is a shell builtin, so we go via cmd.exe. Empty title arg is intentional.
      cmd = "cmd";
      args = ["/c", "start", "", url];
      break;
    default:
      cmd = "xdg-open";
      args = [url];
      break;
  }

  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"
  );
}
