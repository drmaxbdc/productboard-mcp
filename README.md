# @drmaxbdc/productboard-mcp

MCP server for the [Productboard](https://www.productboard.com/) API v2. Provides 30 tools covering entities, notes, relationships, configurations, members, and analytics via the Model Context Protocol.

> **V2 only.** Productboard API v1 has been retired (it now returns HTTP 410), and every tool in this package runs on API v2. No tool was removed in 2.2.0; `get_note_v1` is kept as a deprecated alias of `get_note`.

## Features

- **V2 only** — all CRUD plus list/get/search/resolve on notes and entities run on Productboard API v2
- **Role-aware sign-in** — OAuth detects your Productboard role (admin, maker, contributor) and requests only the scopes that role can hold, so Contributors can sign in
- **30 tools** — entities CRUD+search, notes CRUD+search+relationships, configurations, members, analytics
- **`search_notes`** — v2 search with fulltext `term` (v2 `data.search.query`), tag filters and `last` relative windows (translated to v2 `updatedAt.from`). Multi-tag AND (`allTags`) is applied client-side over v2's OR results, scanning at most 2000 notes and warning when the cap is hit.
- **`resolve_note`** — resolve numeric ID, web UI URL, or deep link to a v2 note
- **`list_all_notes`** — bulk fetch with auto-pagination via v2 (max 5000)
- **`list_members`** / **`get_member`** — workspace member lookup

## Installation

```bash
npx -y @drmaxbdc/productboard-mcp
```

## Authentication

This MCP supports two auth paths. **OAuth (default)** is recommended for fresh installs; **PAT (fallback)** is fully supported for back-compat and headless / CI use.

### OAuth 2.0 (recommended)

When neither `PRODUCTBOARD_ACCESS_TOKEN` nor a stored OAuth state exists, the MCP server runs the Productboard OAuth Authorization Code flow with PKCE at first start. The resulting access + refresh tokens are persisted to a platform-native cache directory and refreshed automatically.

#### Role-aware sign-in and scopes

The MCP requests only the scopes your Productboard role is allowed to hold. Productboard rejects a request for scopes the role cannot have, and that error stays on the Productboard page, so the right set has to be chosen before you are redirected.

1. **First approval (everyone).** The browser opens a local consent page with an **Allow delete operations (makers and admins only)** checkbox. The first approval requests the baseline scopes.
2. **Role detection.** The role is read from the access token that comes back. Contributors are done after step 1.
3. **Second approval (makers and admins).** After the first approval a local page says that step 1 of 2 is done, lists the extra access your role allows and links to a second Productboard approval for it. Productboard may ask for your workspace domain again. The consent page warns about the two approvals up front, and if you close the tab, `http://127.0.0.1:7779/` reopens the step-2 page while the sign-in is still waiting. If you decline or the page rejects it, the baseline token stays active, the MCP logs which scopes were not granted, and the startup upgrade does not ask again for 7 days. If you ticked "Allow delete operations" and Productboard rejected the request, delete `tokens.json` and sign in again without ticking it.
4. **Upgrade of an existing install.** When the stored sign-in lacks scopes your role should have (for example after updating from 2.1.x), the server opens a local page once that lists the missing access and links to Productboard. The current sign-in keeps working meanwhile; a tool that needs a missing scope says that the approval is waiting in your browser.

| Role | Scopes requested |
| --- | --- |
| Admin | baseline + `entities:write` + `analytics:read` (+ `entities:delete`, `notes:delete` if "Allow delete operations" is ticked) |
| Maker | baseline + `entities:write` (+ `entities:delete`, `notes:delete` if "Allow delete operations" is ticked) |
| Contributor | baseline |
| Viewer | not supported |

Baseline: `entities:read`, `notes:read`, `notes:write`, `members:read`, `members:pii:read`, `teams:read`.

- `analytics:read` (the `get_member_activities` tool) is requested for admins only. It is not requested for makers by default (unverified whether the maker role may hold it); existing grants are kept on upgrade, so a maker whose earlier token held it keeps it. A Contributor gets an error explaining that the role does not allow it. A Maker without the scope is told how to try it: add `analytics:read` to `PRODUCTBOARD_OAUTH_SCOPES` (the error prints the full list to set), delete `tokens.json` and restart to sign in with those scopes; if Productboard then answers "Scopes … are not allowed for role maker", the role does not allow it.
- **Viewers are not supported.** Productboard's API does not let the viewer role read feedback, so sign-in stops with a clear message instead of waiting for a consent that cannot succeed.
- **Existing installs are upgraded automatically.** If a stored token from an earlier version lacks the scopes for your role, the MCP opens one browser approval at startup, at most once every 7 days. The upgrade keeps every scope already granted (except the replaced `members_pii:read`), so it never narrows your access. The current token keeps working in the meantime, and you can ignore or close the page.
- **Fixed scopes.** Setting `PRODUCTBOARD_OAUTH_SCOPES` pins the requested scopes and skips all role detection and upgrades.

Each MCP installation needs an OAuth `client_id` to drive the flow. Three sources, checked in this order:

1. **`PRODUCTBOARD_OAUTH_CLIENT_ID` env var** — explicit per-consumer override (see below).
2. **Embedded Dr.Max default `client_id`** — baked into the package at build time. Dr.Max users get OAuth working out of the box with zero config; non-Dr.Max consumers should override (the Dr.Max app's consent screen says "Dr.Max BDC", which is confusing for unrelated workspaces).
3. **Dynamic Client Registration (`POST /oauth2/register`)** — documented at [developer.productboard.com/reference/oauth-public-client](https://developer.productboard.com/reference/oauth-public-client.md). **Returns HTTP 404 on `app.productboard.com`.** A working registration endpoint exists on `mcp.productboard.com`, but the tokens it issues are for Productboard's own MCP and are rejected by the REST API (HTTP 401), so it cannot be used by this server. The code still attempts the documented endpoint as a last resort and, on 404, prints manual registration steps.

Storage locations:

| OS | Path |
| --- | --- |
| macOS | `~/Library/Application Support/productboard-mcp/{tokens.json, registration.json}` |
| Linux | `${XDG_CONFIG_HOME:-$HOME/.config}/productboard-mcp/{tokens.json, registration.json}` |
| Windows | `%APPDATA%\productboard-mcp\{tokens.json, registration.json}` |

Tokens are written with permissions `0600` (POSIX). Refresh is automatic — access tokens are renewed 5 minutes before expiry, and refresh tokens (180-day validity) rotate on every use.

If you need to start setup over (change role or delete setting, switch to a different PB workspace, etc.), delete `tokens.json` and restart the MCP. To also force a new `client_id` resolution, delete `registration.json` as well.

#### Registering your own OAuth app (non-Dr.Max consumers)

Dynamic Client Registration is not usable for this server (see above), so every OAuth app must be registered manually via PB admin UI. Note that PB's UI does not offer a Public Client / PKCE-only option — every manually-registered app is a Confidential Client with a `client_secret`, so both env vars below are required.

1. Sign in to Productboard as an admin and open [https://app.productboard.com/oauth2/applications](https://app.productboard.com/oauth2/applications).
2. Click **New OAuth application**.
3. Fill in the form. Critical fields:
   - **Redirect URI:** `http://127.0.0.1:7779/callback`. If you change `PRODUCTBOARD_OAUTH_CALLBACK_PORT`, also re-register the matching URL here.
   - **API V2 Scopes:** enable every scope the server may request: `entities:read`, `entities:write`, `entities:delete`, `notes:read`, `notes:write`, `notes:delete`, `analytics:read`, `members:read`, `members:pii:read`, `teams:read`. Each user is only asked for the subset their role allows (see the table above).
4. Save and copy both the issued `client_id` and `client_secret` (PB only shows the secret once).
5. Set both env vars and restart:

   ```bash
   export PRODUCTBOARD_OAUTH_CLIENT_ID='paste-your-client-id-here'
   export PRODUCTBOARD_OAUTH_CLIENT_SECRET='paste-your-client-secret-here'
   ```

The MCP sends `client_secret` in every `POST /oauth2/token` call (initial code-for-tokens exchange and every refresh). It is never persisted to `tokens.json` — read from env at each request so it stays in whatever store you chose for it.

#### Optional env vars

| Env var | Default | Purpose |
| --- | --- | --- |
| `PRODUCTBOARD_AUTH_MODE` | (unset = auto) | Set to `oauth` to force OAuth even if `PRODUCTBOARD_ACCESS_TOKEN` is set; set to `pat` to require PAT (good for CI). |
| `PRODUCTBOARD_OAUTH_CLIENT_ID` | (embedded Dr.Max) | Your own OAuth app's client_id. Required for non-Dr.Max consumers, since dynamic registration is not usable for this server. |
| `PRODUCTBOARD_OAUTH_CLIENT_SECRET` | (unset) | Required when using a Confidential Client (i.e. anything registered via PB's admin UI). Typically supplied by internal setup tooling via the MCP config env block. Without it, the missing secret is reported on the first tool call instead of opening a browser. |
| `PRODUCTBOARD_SETUP_HINT` | (unset) | Deployment-specific remediation text appended to credential errors, e.g. `"Re-run ./setup.sh to paste the sign-in secret."` Useful when the secret is distributed by internal tooling. |
| `PRODUCTBOARD_OAUTH_CALLBACK_PORT` | `7779` | Override the callback port. Re-register the matching `http://127.0.0.1:<port>/callback` URI in your OAuth app. |
| `PRODUCTBOARD_OAUTH_TOKEN_PATH` | (platform-native, see above) | Override the tokens.json location (e.g. for Docker volumes). |
| `PRODUCTBOARD_OAUTH_REGISTRATION_PATH` | (platform-native, see above) | Override the registration.json location. |
| `PRODUCTBOARD_OAUTH_SCOPES` | (role-aware consent page) | Space- or comma-separated scopes. Pins the requested scopes and skips role detection, the second approval and startup upgrades. |

### Personal Access Token (PAT, fallback)

Generate a PAT in Productboard at Settings → Integrations → Public API. Then set:

```bash
export PRODUCTBOARD_ACCESS_TOKEN='your-pat-here'
```

When this env var is set, the MCP uses PAT auth and does not run the OAuth flow. PAT is the right choice for:

- Headless environments (CI, Docker containers without a browser, SSH-only servers)
- Backwards compatibility with existing deployments that already provision the env var
- Quick local development / debugging

PATs are not limited by OAuth scopes; they act with the permissions of the user who created them. PATs do not expire on their own but can be revoked by your PB admin at any time. If your PAT stops working mid-session, the MCP surfaces a structured "switch to OAuth" hint so you know how to recover.

## Configuration

### Claude Code (claude.json)

```json
{
  "mcpServers": {
    "productboard": {
      "command": "npx",
      "args": ["-y", "@drmaxbdc/productboard-mcp"],
      "env": {
        "PRODUCTBOARD_ACCESS_TOKEN": "your-token-here"
      }
    }
  }
}
```

## Tools

### Notes (V2)

- `list_notes` — list with filters (owner, creator, date range, archived, processed, source). Hides archived notes by default; pass `archived=true` to include.
- `get_note` — get by UUID
- `get_note_v1` — **DEPRECATED** alias for `get_note`. Will be removed in 3.0.0.
- `search_notes` — v2 search with fulltext `term`, tag filters and relative `last` windows (see Features). The response still carries `apiVersion` (always `"v2"`) and a `_warnings` entry when the `allTags` scan cap is reached.
- `resolve_note` — resolve any identifier (UUID, numeric ID, web UI URL, deep link) to a v2 note. Web UI URL lives at `note.links.html`.
- `list_all_notes` — bulk fetch via v2 with auto-pagination (max 5000)
- `create_note` / `update_note` / `delete_note` — CRUD operations
- `get_note_relationships` / `create_note_relationship` / `delete_note_relationship` — note links
- `set_note_customer` — set customer relationship on a note
- `add_note_comment` — post a comment on a note via the undocumented v2 endpoint `POST /v2/notes/{id}/comments`. Comments are write-only (there is no way to read them back); plain text, HTML or Markdown render in the Productboard UI. Needs `notes:write`, which Contributors have. Because the endpoint is undocumented, Productboard may change it without notice.

### Entities (features, objectives, initiatives, etc.)
- `list_entities` / `get_entity` / `search_entities` — read with filters
- `create_entity` / `update_entity` / `delete_entity` — CRUD
- `get_entity_relationships` / `create_entity_relationship` / `delete_entity_relationship` — links
- `set_entity_parent` — set parent relationship

### Configuration
- `get_entity_configurations` — discover entity types and fields
- `get_note_configurations` — discover note types and fields

### Members
- `list_members` — list workspace members with optional role filter (admin, maker, contributor, viewer)
- `get_member` — get member by UUID

Both need `members:read`, which every supported role is granted.

### Analytics
- `get_member_activities` — member activity metrics. Needs `analytics:read`, which is requested for admins only (not requested for makers by default; existing grants are kept on upgrade).

## License

MIT — see [LICENSE.md](LICENSE.md)
