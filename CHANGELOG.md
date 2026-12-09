# Changelog

All notable changes to `@drmaxbdc/productboard-mcp` are documented here.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0] — 2026-11-23

Makes sign-in role-aware, so Contributors can use the server, and moves the last tools off the retired Productboard API v1. Verified against a production workspace. No tool was removed or renamed.

### Fixed
- Contributors can sign in. Previously the consent step requested scopes a Contributor cannot hold, so authorization failed.
- `list_members` and `get_member` work in OAuth mode. They need `members:read`, which was never requested; the old `members_pii:read` scope is replaced by `members:read`, `members:pii:read` and `teams:read`.
- `search_notes` fulltext (`term`) and multi-tag AND (`allTags`) no longer call the retired v1 API (HTTP 410). `term` maps to the v2 fulltext search. `allTags` is applied client-side over the v2 OR results, scanning at most 2000 notes and returning a warning when the cap is hit before `limit` matches are found. The response keeps `apiVersion` (always `"v2"` now).
- A revoked or rotated-away OAuth refresh token no longer leaves the server stuck. The error said a restart would start a new sign-in, but the dead `tokens.json` was loaded again on every start. Now, when Productboard answers `invalid_grant`, the dead file is moved to `tokens.json.invalid` (unless another copy of the server has already stored a newer sign-in), so a restart really opens a fresh sign-in. Productboard replaces the refresh token on every refresh, so this also happens when the same `tokens.json` is used by two copies of the server.
- The local sign-in listener only answers requests addressed to `127.0.0.1` or `localhost` (DNS-rebinding guard) and refuses cross-origin form posts. A duplicate callback (browser retry) no longer fails a sign-in that is being completed, and a second approval or upgrade issued for a different Productboard workspace or user is refused, keeping the current sign-in.
- `add_note_comment` works again. It uses the undocumented v2 endpoint `POST /v2/notes/{id}/comments`, which needs `notes:write` (available to Contributors).
- A 403 `access.missing_scope` error now names the missing scope and says what fixes it: restarting the MCP server (only when the startup upgrade would actually request the scope), deleting `tokens.json` and signing in again (when the upgrade is throttled or the scope is a delete scope that was not opted into), adding the scope to `PRODUCTBOARD_OAUTH_SCOPES` and signing in again (the stored grant is reused on restart), or nothing on this side because the user's Productboard role does not allow it. While a browser approval that adds the scope is still waiting (startup upgrade or second sign-in step), it says to approve it and retry, with the local URL that reopens the page. For a personal access token it says that PAT access follows the token owner's role.

### Changed
- OAuth sign-in is role-aware. The first approval requests a baseline set; the role is read from the access token, and makers and admins are sent to a second approval for their full set. Roles map to scopes as follows (`entities:delete` and `notes:delete` are added only when "Allow delete operations" is ticked, for makers and admins):

  | Role | Scopes |
  | --- | --- |
  | Admin | baseline + `entities:write` + `analytics:read` (+ delete scopes) |
  | Maker | baseline + `entities:write` (+ delete scopes) |
  | Contributor | baseline |

  Baseline: `entities:read`, `notes:read`, `notes:write`, `members:read`, `members:pii:read`, `teams:read`.
- The consent page is a single form with an "Allow delete operations (makers and admins only)" checkbox, replacing the read / read-write / full presets.
- `analytics:read` (used by `get_member_activities`) is requested for admins only. It is not requested for makers by default (unverified whether the maker role may hold it); existing grants are kept on upgrade, and a maker's 403 explains how to try it via `PRODUCTBOARD_OAUTH_SCOPES`.
- Makers and admins approve twice on first sign-in (baseline, then full set). The consent page says so up front, and between the two approvals a local "Step 1 of 2 complete" page lists the extra access and links to the second approval instead of redirecting silently. The startup upgrade also opens a local page that explains the request before linking to Productboard.
- Existing OAuth installs whose stored scopes lack their role's scopes are upgraded automatically at server start with one browser approval, at most once every 7 days. The upgrade keeps every scope already granted (except the replaced `members_pii:read`), so it never narrows access. The current token keeps working until the upgrade is approved.
- `PRODUCTBOARD_OAUTH_SCOPES` is unchanged: when set, it fixes the requested scopes and skips all role detection and upgrades.
- Users of the former "Read only" preset are asked by the upgrade to approve their role's write scopes. To keep read-only access, set `PRODUCTBOARD_OAUTH_SCOPES`.
- `list_members` accepts `role: "viewer"` as a filter value.
- The manual OAuth app registration hint lists the scopes this server requests.

### Removed
- The internal v1 HTTP client and its helpers. No tool was removed; `get_note_v1` remains as a deprecated alias of `get_note` and is removed in 3.0.0.

### Known limitations
- Productboard viewers are not supported: the API does not let a viewer read feedback, and sign-in reports this instead of requesting scopes.
- Comments are write-only. `add_note_comment` can post a comment (plain text, HTML or Markdown render in the Productboard UI) but there is no endpoint to read comments back.
- `add_note_comment` relies on an undocumented endpoint that Productboard may change without notice.
- Productboard's Dynamic Client Registration on `app.productboard.com` (`POST /oauth2/register`) still returns HTTP 404. A working registration endpoint exists on `mcp.productboard.com`, but the tokens it issues are rejected by the REST API, so it cannot be used here; register an OAuth app manually (see the README).

## [2.1.1] — 2026-09-04

Patch release for two packaging defects shipped in 2.1.0. No behaviour changes.

### Fixed
- The version reported over MCP `initialize` is now derived from `package.json`. The hardcoded literal it replaced had drifted: 2.1.0 advertised itself as `2.0.3`, so clients logging the handshake saw the wrong version.
- `repository.url` is normalized to `git+https://...`. npm was rewriting it on the fly at publish time and warning on every release.

## [2.1.0] — 2026-09-04

### Added
- `PRODUCTBOARD_SETUP_HINT` — optional deployment-specific remediation text appended to credential errors, so internal distribution tooling can tell users exactly what to re-run without this package hardcoding any one organization's setup.
- First unit tests in the package (`node --test`, no new dependencies), covering the pure auth helpers.

### Changed
- A missing `PRODUCTBOARD_OAUTH_CLIENT_SECRET` is now reported on the first tool call instead of opening a browser for a consent that cannot succeed. Recorded as a deferred `setupError`, not a startup throw, so the server still starts and the remediation is visible to the caller rather than lost to `process.exit(1)`.
- `invalid_client` responses now name the client secret as the cause — wrong value, pasted with surrounding quotes or its variable name, or rotated.
- A `400 invalid_client` during token refresh is no longer misreported as an expired refresh token, which previously sent users into a re-authorization that failed identically.
- The client secret is now sanitised on read: wrapping quotes, a leading variable name with `=` or `:`, and a trailing comma are stripped, so a value pasted straight out of a JSON snippet works.
- Two error messages that named one organization's internal setup tool now use `PRODUCTBOARD_SETUP_HINT` instead, so the published package carries no deployment-specific remediation of its own.

## [2.0.3] — 2026-05-27

Hotfix: makes 2.0.2's OAuth path actually finish. The 2.0.2 design assumed all manually-registered Productboard OAuth apps were Public Clients (PKCE-only, no secret). They are not: PB's admin UI issues a `client_secret` for every manually-registered app, with no Public Client / PKCE-only option. Authorize succeeds but token exchange fails with HTTP 400.

### Added

- **`PRODUCTBOARD_OAUTH_CLIENT_SECRET` env var.** When set, included in `POST /oauth2/token` for both the initial authorization-code exchange (in `oauth-setup.ts`) and every subsequent refresh (in `oauth-refresh.ts`). Stripped of CR/LF and trimmed before use. Not persisted to `tokens.json` — re-read from env at each refresh, so the secret stays in whatever store the consumer chose (tars `roles.json`, Claude Code MCP config env block, shell init, etc.).
- **`resolveClientSecret()` helper** in `src/auth/types.ts`. Lives in `types.ts` (not `resolver.ts`) so `oauth-refresh.ts` can import it without creating a `resolver` ↔ `refresh` circular import.

### Changed

- **404 error message in `registerClient()`** now instructs the user to copy both `client_id` and `client_secret` from PB admin UI and export both env vars. Previously instructed only on `client_id`.
- **`SetupOptions.clientSecret` field** added; threaded through `HandlerContext` to the token-exchange body.

### Known issues (still upstream)

- **Productboard's `POST /oauth2/register` still returns HTTP 404** (Kong gateway, no backend wired). When upstream is fixed, the dynamic-registration path will activate automatically and produce a true Public Client — at which point `PRODUCTBOARD_OAUTH_CLIENT_SECRET` becomes optional. The code already handles both cases (omits `client_secret` from the request when undefined).

### Migration notes for callers

- **Nothing breaks for PAT users.** PAT mode is unaffected.
- **Dr.Max users on tars:** after `roles.json` is bumped to 2.0.3, `PRODUCTBOARD_OAUTH_CLIENT_SECRET` must be added to the productboard MCP's env block alongside the existing config. Without it, token exchange returns HTTP 400.
- **Non-Dr.Max consumers:** must register their own OAuth app in PB admin UI and set both `PRODUCTBOARD_OAUTH_CLIENT_ID` and `PRODUCTBOARD_OAUTH_CLIENT_SECRET`. The 404 error message now walks through both.
- **Existing OAuth installations from 2.0.2:** delete `tokens.json` (the 2.0.2 attempt never succeeded) and restart with the secret env var set.

## [2.0.2] — 2026-05-27

Hotfix: makes OAuth usable today by embedding a Dr.Max-registered `client_id` as the default, working around an upstream Productboard bug in `POST /oauth2/register` that returns HTTP 404 in production. The dynamic-registration code path is unchanged and will start working automatically the day Productboard fixes the endpoint.

### Added

- **Embedded `DEFAULT_OAUTH_CLIENT_ID`** in `src/auth/types.ts` pointing at Dr.Max's OAuth application registered manually at [https://app.productboard.com/oauth2/applications](https://app.productboard.com/oauth2/applications). Used as the default when no `PRODUCTBOARD_OAUTH_CLIENT_ID` env override and no stored `registration.json` exist.
- **Resolver priority chain extended** to check `DEFAULT_OAUTH_CLIENT_ID` after disk-recovery and before falling back to dynamic registration. The chosen `client_id` is persisted to `registration.json` so subsequent starts skip the chain.

### Changed

- **`registerClient()` 404 handling** now surfaces a long, actionable message: how to register an OAuth app manually in PB admin UI, what redirect URI to use, what scopes to pick, and which env var to export. Replaces the previous generic config_invalid error that exposed only the upstream response body.

### Known issues (upstream)

- **Productboard's Dynamic Client Registration endpoint (`POST /oauth2/register`) returns HTTP 404** in production (Kong gateway, no backend wired). The endpoint is documented at [oauth-public-client.md](https://developer.productboard.com/reference/oauth-public-client.md). A support ticket has been filed. When upstream resolves, this MCP will use dynamic registration automatically — no code change needed.

### Migration notes for callers

- **Nothing breaks for PAT users.** PAT mode is unaffected.
- **Dr.Max users on tars:** after `roles.json` is bumped to 2.0.2, OAuth setup works out of the box (embedded Dr.Max client_id, then chooser, then PB consent, then tokens persisted).
- **Non-Dr.Max consumers:** must register their own OAuth app in PB admin UI and set `PRODUCTBOARD_OAUTH_CLIENT_ID` env var. The error message that fires when no override is set walks them through the steps.

## [2.0.1] — 2026-05-26

Adds OAuth 2.0 Authorization Code flow (with PKCE) as a second authentication option alongside the existing Personal Access Token (PAT) path. Both paths are first-class and fully supported; OAuth is preferred for fresh installs because it offers rotation, per-user audit trail, and browser-based onboarding instead of admin-issued tokens.

### Added

- **OAuth 2.0 authentication via Public Client Self-registration (RFC 7591).** First-run flow: the MCP dynamically registers itself as a public OAuth client at `POST https://app.productboard.com/oauth2/register` (no manual app registration needed), then opens a browser-based scope chooser (Read only / Read+Write / Full), then runs the standard Productboard authorize-and-consent flow with PKCE. Tokens are persisted to the platform-native cache directory with file perms `0600` and refreshed proactively (5-minute buffer before expiry) and reactively (one retry after a 401). The 60-minute refresh-token grace window in Productboard's OAuth implementation is leveraged to handle multi-process token contention without explicit file locking. The dynamically registered `client_id` is persisted separately to `registration.json` so deleting `tokens.json` to re-authorize does not burn a registration quota slot (PB rate-limits registration to 5/min, 50/day per IP).
- **`PRODUCTBOARD_AUTH_MODE` env var.** Optional. `oauth` forces OAuth even if `PRODUCTBOARD_ACCESS_TOKEN` is set; `pat` requires the env var. Unset → auto (priority tree: PAT env > OAuth tokens.json > setup flow).
- **`PRODUCTBOARD_OAUTH_CLIENT_ID` env var.** Optional advanced override. Pre-register your own custom-branded OAuth app in your PB workspace and set this env var to bypass the self-registration step. Most users don't need it.
- **`PRODUCTBOARD_OAUTH_CALLBACK_PORT` env var.** Optional override of the default `7779` callback port (also re-register the new URL in your PB OAuth app if using your own pre-registered client).
- **`PRODUCTBOARD_OAUTH_TOKEN_PATH` env var.** Optional override of the tokens.json location (Docker volumes, multi-tenant test setups).
- **`PRODUCTBOARD_OAUTH_REGISTRATION_PATH` env var.** Optional override of the registration.json location.
- **`PRODUCTBOARD_OAUTH_SCOPES` env var.** Optional space- or comma-separated list of scopes; bypasses the chooser page.

### Changed

- **`apiRequest` / `v1ApiRequest` are now Bearer-source-agnostic.** They consult an injected `AuthResolution` instead of reading `PRODUCTBOARD_ACCESS_TOKEN` directly. PAT mode preserves the previous behavior byte-for-byte.
- **HTTP 401 now triggers a refresh+retry once** in OAuth mode, or a structured "switch to OAuth" hint in PAT mode (instead of a raw `Bad token` error).
- **Bearer values are now validated client-side** before assembling the Authorization header: leading/trailing whitespace and embedded CR/LF are rejected with a clean error. This prevents the kind of "Productboard PAT label + newline pasted into env" mishap from echoing the token back in an HTTP-header-validation exception.

### Internal

- New `src/auth/` directory: `types.ts`, `token-store.ts`, `oauth-setup.ts`, `oauth-refresh.ts`, `resolver.ts`.
- No new npm dependencies. PKCE uses Node's `crypto`; the callback listener uses Node's `http`; browser launch uses `child_process.spawn`.

### Migration notes for callers

- **Nothing breaks.** Existing deployments with `PRODUCTBOARD_ACCESS_TOKEN` set continue to use PAT auth unchanged.
- **Fresh installs without an env var** will see a browser open at first start. Users complete the scope chooser + authorize once; tokens persist across restarts and refresh automatically.
- **Dr.Max tars users:** the new package version will be picked up by `roles.json`; the OAuth migration happens in tars in a separate phased rollout (see the design spec).

## [2.0.0] — 2026-05-17

Migration release for Productboard's REST API v2. Productboard sunsets v1 on
**2026-07-08**; this release moves the MCP off v1 wherever v2 can serve the
query, and clearly flags the few surfaces with no v2 equivalent.

### Breaking

- **Note response shape changed across all note tools.** v1 returned rich
  top-level fields (`displayUrl`, `followers`, `features[].importance`,
  embedded `comments[]`, `totalResults`); v2 returns a leaner shape with
  fields nested under `fields{...}`, relationships under `relationships{...}`,
  and the web UI URL at `links.html` (replacing top-level `displayUrl`).
  Tools affected: `list_notes`, `list_all_notes`, `get_note`, `get_note_v1`,
  `resolve_note`, and the V2 path of `search_notes`.
- **`list_notes` and `list_all_notes` now hide archived notes by default.**
  Pass `archived: true` to include them. To preserve v1-style behavior
  where archived notes mixed in, set `archived: true` explicitly.
- **`list_notes`: `sourceRecordId` filter is now sent as `metadata[source][recordId]`** (was `source[recordId]` in v1). A new `sourceSystem` filter exposes
  v2's `metadata[source][system]` (v1 equivalent: `source[origin]`). Source
  metadata may be empty during the v1→v2 data transition.
- **`list_all_notes`: response no longer carries `totalResults`** (v2 dropped it).
  Pagination still works via `nextPageCursor`.

### Added

- **Hybrid `search_notes`.** Routes to v2 `POST /notes/search` by default; falls
  back to v1 only when `term` (fulltext) is set, `allTags` has 2+ values, or
  both `allTags` and `anyTag` are present (v2 tag filter is OR-only). Response
  carries `apiVersion` (`"v1"` or `"v2"`) and an optional `_warnings` array so
  callers know which path served the query and why.
- **Auto-translated `last` window.** `search_notes`'s `last` relative-window
  strings (`"6m"`, `"10d"`, `"24h"`, `"1h"`) are now translated to v2
  `updatedAt.from` automatically, so `last` no longer forces v1.
- **`list_notes` / `list_all_notes`: `archived` filter.** New optional boolean
  exposing v2's archived-note filter. Default `false`.
- **Claude Code development scaffold.** `CLAUDE.md` captures architecture,
  conventions, v1 inventory, and migration playbook. `docs/v2-migration/`
  vendors the official Productboard v1→v2 migration guide and v2 intro.

### Deprecated

- **`get_note_v1`** is now a thin alias for `get_note`. Both hit v2
  `GET /notes/{id}`. Kept only for backwards compatibility during the
  transition. Will be removed in the next major.
- **`add_note_comment`** has no v2 equivalent (confirmed against the v2 API
  reference and the 2026-05-06 changelog). The tool will stop working on
  **2026-07-08** and will be removed in the next major.

### Removed (effectively — no v2 equivalent)

- Top-level `note.displayUrl` — use `note.links.html`.
- Top-level `note.followers[]` — no v2 alternative.
- Top-level `note.features[]` inline on note responses — call
  `get_note_relationships` per note if you need them. `features[].importance`
  is permanently removed.
- Embedded `note.comments[]` — see `add_note_comment` deprecation.
- `totalResults` in list responses.

### Internal

- `Note` interface extended with optional `links`, `relationships`, `metadata`
  to reflect the v2 shape.
- V1 helpers (`v1ApiRequest`, `v1PaginatedRequest`, `X-Version: 1` header,
  `V1Note` type) remain in [src/api/client.ts](src/api/client.ts) for the
  narrow `search_notes` v1 fallback and `add_note_comment`. These will be
  deleted in the v2.0.0-cleanup release once v1 sunsets.
- MCP server `version` field bumped to `"2.0.0"` so clients querying server
  capabilities see the published version.
- `search_entities` tool description now warns that the `name` filter is
  currently ignored by Productboard's upstream `POST /entities/search`
  (verified 2026-05). Callers needing name-based search should use
  `list_entities` (its `name` filter works as a partial match).
- Removed unused `PatchOperation` / `SearchFilter` / `MemberActivity`
  interfaces from `src/types.ts`.
- Clarified the `resolve_note` scan: it intentionally omits the `archived`
  parameter because Productboard's v2 default returns both archived and
  non-archived notes (passing `archived=true` would strict-filter to
  archived-only).

### Migration notes for callers

- If you read `note.displayUrl`, switch to `note.links.html`.
- If you read `note.followers` / `note.features[].importance`, accept the loss
  or call relationship endpoints separately.
- If you relied on `totalResults` for "how many notes match?", iterate the
  pages and count, or change the UX to paginate-as-you-go.
- If you were calling `search_notes(term="...")`, that still works via v1
  fallback until 2026-07-08; plan for an alternative (e.g. embeddings index
  on top of `list_all_notes`) before then.
- If you were calling `add_note_comment`, plan to remove that integration
  point before 2026-07-08.
