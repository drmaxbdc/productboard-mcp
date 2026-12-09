# @drmaxbdc/productboard-mcp

## Project Overview

MCP (Model Context Protocol) server for the [Productboard](https://www.productboard.com/) API. Exposes ~30 tools covering entities, notes, relationships, configurations, members, and analytics. The server is **V2 only**: Productboard API v1 has been retired (HTTP 410) and the internal V1 client was removed in 2.2.0. `get_note_v1` survives as a deprecated alias of `get_note` (removed in 3.0.0).

**Migration status:** complete. Every former V1 call site now runs on v2 or was accepted as a parity gap; see the inventory and the [Productboard v2 migration](#productboard-api-v2-migration-completed) notes below.

## Stack

- Language: TypeScript (ESM, `"type": "module"`)
- Runtime: Node.js >= 18
- SDK: `@modelcontextprotocol/sdk` ^1.12.1
- Validation: `zod` ^3.24.2
- Build: `tsc` → `build/`
- Distribution: npm package `@drmaxbdc/productboard-mcp`, run via `npx -y @drmaxbdc/productboard-mcp`

No test framework, linter, or CI workflow is configured.

## Development

### Build

```bash
npm run build      # tsc → build/
```

### Run locally

```bash
PRODUCTBOARD_ACCESS_TOKEN=... npm start
```

### Publish

```bash
npm publish        # prepublishOnly → build
```

## Architecture

Entry point [src/index.ts](src/index.ts) bootstraps the MCP server from [src/server.ts](src/server.ts) over stdio.

```text
src/
  index.ts                       # npm bin entry (#!/usr/bin/env node)
  server.ts                      # creates McpServer, registers tool groups
  types.ts                       # shared types: PaginatedResponse, etc.
  utils.ts                       # toolResult / toolError / ProductboardApiError
  api/
    client.ts                    # HTTP layer — V2 only
  tools/
    configuration-tools.ts       # /entities/configurations, /notes/configurations
    entity-tools.ts              # /entities CRUD + search
    relationship-tools.ts        # /entities/{id}/relationships, set_entity_parent
    note-tools.ts                # /notes CRUD, search, comments (all V2)
    member-tools.ts              # /members, /teams
```

**HTTP layer ([src/api/client.ts](src/api/client.ts)).** Single file owning two exports:

- `apiRequest` — V2 calls against `https://api.productboard.com/v2`, JSON body, bearer auth.
- `paginatedRequest` — V2 cursor pagination via `links.next` (no `pageSize` control; ~100/page).

Both share the same retry-on-429 logic with `Retry-After` honoring and the same error shape (`ProductboardApiError`). V2 error bodies have the form `{errors:[{code,title,detail}]}`. A 403 `access.missing_scope` is rewritten by `describeMissingScope()` to say what fixes it: approving the browser request that is already waiting (when `AuthResolution.pendingApprovalUrl(scope)` returns a URL), a restart (only when `AuthResolution.wouldUpgradeRequest(scope)` is true), deleting `tokens.json` and signing in again (throttled upgrade, or a delete scope without opt-in), adding the scope to `PRODUCTBOARD_OAUTH_SCOPES` and signing in again (the stored grant is reused on restart), or nothing because the role does not allow the scope; for PATs it says access follows the token owner's role (PATs are not scope-limited).

**Tool modules.** Each `tools/*.ts` file exports a single `registerXTools(server)` function that calls `server.tool(name, description, zodSchema, handler)` for each tool. Handlers wrap calls in `try/catch` and return `toolResult(data)` or `toolError(err)`. New tools should follow this same shape; do not invent new error formats.

**Analytics tool.** `get_member_activities` is registered inline in [src/server.ts](src/server.ts) rather than its own file — fine for a single endpoint, but if a second analytics tool is added, extract `analytics-tools.ts`.

**Naming.** `verb_object` (e.g. `list_notes`, `create_entity`, `resolve_note`). The only remaining `_v1`-suffixed tool is the deprecated alias `get_note_v1` (removed in 3.0.0).

### V1 call-site inventory (all migrated)

No V1 calls remain; `v1ApiRequest` / `v1PaginatedRequest` and the `X-Version` header were deleted in 2.2.0. Productboard API v1 is retired (HTTP 410). Former call sites, all in [src/tools/note-tools.ts](src/tools/note-tools.ts):

| Tool               | Former V1 endpoint                                       | Status                                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_all_notes`   | ~~`GET /notes` (bulk)~~                                  | **Migrated** — uses v2 `listnotes` via `paginatedRequest`. Lost: `followers[]`, `comments[]`, `totalResults`, `features[].importance`, top-level `displayUrl` (use `links.html`). New: default `archived=false`, `metadata.source.system`/`recordId` filter (company/note source metadata is fully migrated on the PB side). |
| `get_note_v1`      | ~~`GET /notes/{id}` (rich)~~                             | **Migrated as deprecated alias** — now calls v2 `getnote` (same as `get_note`). Lost: `followers[]`, embedded `comments[]`, `features[].importance`. `displayUrl` available at `links.html`. Removed in 3.0.0.                          |
| `resolve_note`     | ~~Scans v1 `/notes` for `displayUrl` match~~             | **Migrated** — scans v2 `listnotes` matching `links.html`. Same 500-note search horizon (v2 has no lookup by the numeric ID shown in UI URLs). Surfaces v2 shape.                                                                      |
| `search_notes`     | ~~Hybrid v1/v2~~                                         | **V2-only** — `POST /notes/search`. `term` maps to v2 fulltext `data.search.query` (rollout is gated per workspace). v2 has no tag AND, so `allTags` (2+ tags, or combined with `anyTag`) is applied client-side over v2 OR results with a 2000-note scan cap and a `_warnings` entry. `last` relative windows become `updatedAt.from`. Response keeps `apiVersion` (always `"v2"`). |
| `add_note_comment` | ~~`POST /notes/{id}/comments`~~                          | **Moved to an undocumented v2 endpoint** — `POST /v2/notes/{id}/comments` with `{"data":{"content":...}}`. Schema-validated route, not in the OpenAPI spec, reference or changelog, so it may change without notice. Write-only: no endpoint lists or reads comments. Needs `notes:write` (Contributors have it). |

## Authentication

The MCP supports two auth modes. They share the same `apiRequest()` entry point but resolve Bearer tokens differently.

**PAT mode** (`PRODUCTBOARD_ACCESS_TOKEN` env var set, OR `PRODUCTBOARD_AUTH_MODE=pat`): Sync env-var read, no refresh, no recovery on 401 — surface a structured "switch to OAuth" hint instead.

**OAuth mode** (default when no PAT env var, OR `PRODUCTBOARD_AUTH_MODE=oauth`): On first start, the resolver picks the OAuth `client_id` from one of (in order): `PRODUCTBOARD_OAUTH_CLIENT_ID` env override, a stored `registration.json`, the recovered `clientId` field of an existing `tokens.json`, or the embedded `DEFAULT_OAUTH_CLIENT_ID` for the Dr.Max-registered OAuth app. Only as a last resort does the resolver fall through to `POST /oauth2/register` (Dynamic Client Registration, RFC 7591) on `app.productboard.com` — that endpoint is documented but returns HTTP 404. A working DCR endpoint exists on `mcp.productboard.com`, but the tokens it issues are MCP-only and the REST API rejects them (401), so it cannot serve this server; the code keeps the documented path and prints manual-registration steps on 404. Once a `client_id` is resolved, the MCP persists it to `registration.json`, opens a browser to a local consent page at `http://127.0.0.1:7779/`, runs the PB authorize-and-consent flow, and exchanges the returned code for tokens. Both `tokens.json` and `registration.json` persist to `~/Library/Application Support/productboard-mcp/` (macOS path; see [src/auth/token-store.ts](src/auth/token-store.ts) and [src/auth/oauth-register.ts](src/auth/oauth-register.ts) for Linux/Windows). Refresh happens proactively 5 minutes before expiry and reactively on 401.

**Role-aware scopes.** PB rejects a scope request containing scopes the user's role cannot hold, and the error stays on the PB page (no redirect back), so the right set must be chosen before redirecting. Flow:

1. Step 1 requests `BASELINE_SCOPES`: `entities:read notes:read notes:write members:read members:pii:read teams:read`. The consent page is a single form with an "Allow delete operations (makers and admins only)" checkbox (no presets).
2. The role is read from the access-token JWT `role` claim (`decodeTokenRole()` in [src/auth/types.ts](src/auth/types.ts); signature not verified — it is a UX hint only; never log the token or payload, log the role only). Unknown or missing role is treated as baseline-only.
3. Makers and admins get a local "Step 1 of 2 complete" page (`renderRoleStepPage()`) that lists the extra access and links to a second approval with `targetScopes(role, {allowDelete})`; GET `/` re-serves it while step 2 is pending. If step 2 is rejected or times out, the baseline token stays active, no `setupError` is recorded, and stderr lists the scopes not granted. The step-1 tokens are persisted with `lastUpgradeAttemptAt` when step 2 starts, so an abandoned step 2 is throttled like a startup upgrade. Callbacks without code/state or with a state of no pending step are answered 400 and ignored (`classifyCallback()`). Viewers get a clear "unsupported" message.
4. At startup, an existing OAuth install whose stored scopes lack its role's target is upgraded with one browser approval (via a local explanatory page, `renderUpgradePage()`), throttled to once per 7 days (`UPGRADE_RETRY_MS`). The old token keeps working meanwhile. The upgrade requests the target plus every scope already granted (minus the replaced `members_pii:read`, and minus delete scopes without the opt-in), so it never narrows a grant; "missing" is computed against the target only.
5. `PRODUCTBOARD_OAUTH_SCOPES` (fixed-scope override) wins: when set, all role logic and upgrades are skipped.

| Role        | Scopes                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| admin       | baseline + `entities:write` + `analytics:read` (+ `entities:delete notes:delete` if delete box ticked)     |
| maker       | baseline + `entities:write` (+ `entities:delete notes:delete` if delete box ticked)                        |
| contributor | baseline                                                                                                   |
| viewer      | unsupported (no scopes requested)                                                                          |

Use the granular scope names (`members:read`, `members:pii:read`, `teams:read`); the legacy `members_pii:read` is no longer requested. `analytics:read` is requested for admins only; it is not requested for makers by default (unverified whether the maker role may hold it), and existing grants are kept on upgrade. Such unverified role/scope pairs live in `UNVERIFIED_ROLE_SCOPES` ([src/auth/types.ts](src/auth/types.ts)); their 403 points to `PRODUCTBOARD_OAUTH_SCOPES` instead of saying the role forbids it.

**`PRODUCTBOARD_OAUTH_CLIENT_SECRET`** is read at every token-endpoint call (initial exchange + each refresh) via `resolveClientSecret()` in [src/auth/types.ts](src/auth/types.ts). When set, included in `POST /oauth2/token` form body. Required for any app registered via PB's admin UI (which always issues a `client_secret` — there is no "Public Client" / PKCE-only option in that UI). Omitted from the request when undefined so a PKCE-only Public Client would still work if one is ever registered. The secret is **never persisted to `tokens.json`** — it is read from env at each request, so it stays in whatever store the deployment chose (typically the Claude Code MCP config env block, written by the consumer's own setup tooling). Deployments that distribute it this way should also set `PRODUCTBOARD_SETUP_HINT`, whose text is appended verbatim to credential errors so the user is told what to re-run. If the secret is missing while the embedded `DEFAULT_OAUTH_CLIENT_ID` is in use, `isMissingRequiredClientSecret()` records a deferred `setupError` and **no browser is opened** — the error surfaces on the first tool call. Note the browser otherwise opens at **MCP process start** (`createAuthResolution()` in `main()`), not on the first tool call.

**Priority tree** (in [src/auth/resolver.ts](src/auth/resolver.ts)):

1. `PRODUCTBOARD_AUTH_MODE=oauth` → OAuth (ignore PAT env)
2. `PRODUCTBOARD_AUTH_MODE=pat` → PAT (require env var)
3. Otherwise: `PRODUCTBOARD_ACCESS_TOKEN` set → PAT; `tokens.json` exists → OAuth; neither → resolve the OAuth client_id (env override → `registration.json` → tokens.json recovery → embedded Dr.Max default → fresh `POST /oauth2/register` if all else fails), then trigger OAuth setup.

**Code organization:**

- [src/auth/types.ts](src/auth/types.ts) — types, role/scope helpers (`BASELINE_SCOPES`, `targetScopes`, `decodeTokenRole`), constants (timeouts, default port, PB endpoints, placeholder client_id)
- [src/auth/token-store.ts](src/auth/token-store.ts) — read/atomic-write of tokens.json with `0600` perms
- [src/auth/oauth-refresh.ts](src/auth/oauth-refresh.ts) — proactive + reactive refresh, retry/backoff, `invalid_grant` hard error; on `invalid_grant` the dead tokens.json is moved to `tokens.json.invalid` (`quarantineTokens()`, only if it still holds the rejected refresh token) so a restart runs a fresh sign-in
- [src/auth/oauth-setup.ts](src/auth/oauth-setup.ts) — PKCE, local HTTP listener with `/`, `/start`, `/callback` routes, role-aware consent page (delete checkbox), second approval, browser launch
- [src/auth/oauth-register.ts](src/auth/oauth-register.ts) — RFC 7591 Dynamic Client Registration (404 on `app.productboard.com`; see above). `registerClient()` POSTs to PB's `/oauth2/register`; `readRegistration()` / `writeRegistration()` for the per-install `registration.json` persistence
- [src/auth/resolver.ts](src/auth/resolver.ts) — priority tree, env-var validation, startup scope upgrade, `getRole()`, exposes `createAuthResolution()`
- [src/api/client.ts](src/api/client.ts) — calls `requireResolution().getBearer()` instead of reading env directly; 401 handler does forceRefresh + retry-once in OAuth mode

**Bearer validation.** All Bearer values are cleaned of CR/LF and trimmed in `buildHeaders()` before assembly. This prevents the "PAT label + newline" mishap (which once leaked a token into an HTTP-header-validation error response). If a token contains illegal chars, the server throws a clear error before making the request — the token does not appear in any log.

**Don't.**

- Don't reach for `process.env.PRODUCTBOARD_ACCESS_TOKEN` outside the resolver. Always go through `requireResolution().getBearer()`.
- Don't log Bearer values. The cleanup in `buildHeaders()` is defense-in-depth, not a license to log freely.
- Don't add a synchronous "block until OAuth setup completes" path in `getBearer()`. The MCP initialize handshake must complete in sub-second; if setup is pending, return the structured "pending" error and let the caller retry.

## Conventions

**Commits.** Short imperative subject, version bump suffixed in parens when releasing (e.g. `Fix fields param, teams addItems workaround, add note comments (v1.0.3)`). Body optional; not Conventional Commits.

**Versioning.** Bump `package.json` `version` in the same commit as the user-visible change. No tagging automation. `npm publish` is manual.

**Branching.** Work directly on `main` is fine for small fixes. Use a feature branch for changes that touch the public MCP tool surface.

**Tool schemas.** Zod schemas with `.describe()` on every field — those descriptions are surfaced to MCP clients. Keep them terse and accurate; LLM callers depend on them.

**Tool descriptions.** First sentence is what the tool does; second sentence is when to pick it over a similar tool. Mention "V2" explicitly (and any parity gap) so the model can reason about it.

**Error handling.** Throw `ProductboardApiError` for HTTP failures (already done by `handleResponse`); wrap tool handlers in `try/catch` that returns `toolError(err)`. Don't swallow errors silently.

**Don't.**

- Don't introduce a test framework, linter, or CI workflow as part of unrelated changes — keep the diff focused. We'll add those as a separate workstream.
- Don't add tools or fields that aren't directly requested — the surface is already broad.
- Don't break tool names without a version bump and a note in [README.md](README.md).
- Don't put secrets in the repo. `PRODUCTBOARD_ACCESS_TOKEN` only comes from env.

## Productboard API v2 migration (completed)

Productboard API v1 is retired (HTTP 410). All tools run on v2; the notes below are kept as background for the behavior differences.

**Study material (already vendored — read these before changing the client):**

- [docs/v2-migration/migration-guide.md](docs/v2-migration/migration-guide.md) — full v1→v2 migration guide
- [docs/v2-migration/introduction.md](docs/v2-migration/introduction.md) — v2 overview, endpoint groups, concepts

**Fetching more docs.** Append `.md` to any page on `https://developer.productboard.com/reference/` for an agent-friendly markdown version (e.g. `.../reference/createnote.md`). Always prefer the `.md` variant when reading v2 docs.

**Key v1→v2 behavior changes to design for (from the migration guide):**

1. **No `X-Version` header on v2** — already correct in `apiRequest`.
2. **Cascading deletes** — v2 deletes children of features / release groups automatically. If a tool wraps a destructive op, add a pre-delete child check before issuing the DELETE.
3. **No user/company auto-creation on note create** — v2 returns 404 if the user doesn't exist. Update `create_note` to: try → on 404 create the user via `/entities` → retry.
4. **Minimal create/update responses** — v2 returns `{id, type, links.self}` only. Tools that read fields off the response (e.g. to echo back the full entity) must GET `links.self` afterward, or accept the lean response.
5. **Leaner note responses** — v2 `listnotes` / `getnote` drop `followers[]`, `comments[]`, `totalResults`, `features[].importance`. Verify each note tool's response shape against this.
6. **`keyResult.progress` no longer pre-computed** — compute client-side: `(currentValue − startValue) / (targetValue − startValue) × 100`, guard divide-by-zero.
7. **Note search** — v2 fulltext exists (`data.search.query`, changelog 2026-07-02, gated per workspace) and replaces `term`. Tag AND is still missing (multiple values in a filter are OR), so `allTags` is applied client-side over OR results. **Done.**
8. **Custom field management gap** — v2 cannot create/update/delete company custom field definitions. Reading/writing values to existing fields still works via `/entities`.

**Migration steps (all done):** `list_all_notes`, `get_note_v1` (alias), `resolve_note` and `search_notes` ported to v2; `add_note_comment` moved to the undocumented v2 endpoint; v1 helpers and the `X-Version` header deleted; README updated to drop the hybrid wording.

## Notes for Claude

- When editing the HTTP client, watch the auth header. V2 needs only `Authorization: Bearer` (no `X-Version`).
- Prefer editing existing tool modules over creating new ones. Every domain already has a slot.
- Before writing v2 code from training data, fetch the relevant `.md` doc page — Productboard explicitly recommends this and our training cutoff predates v2 GA.
- Treat the [docs/v2-migration/](docs/v2-migration/) folder as canonical for migration decisions. If it disagrees with this CLAUDE.md, the docs win and CLAUDE.md needs updating.
