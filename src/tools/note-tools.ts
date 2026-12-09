import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { apiRequest, paginatedRequest } from "../api/client.js";
import { toolResult, toolError, ProductboardApiError } from "../utils.js";
import type { Note } from "../types.js";

/**
 * Map a 404 `route.notFound` from the undocumented comments endpoint to a specific
 * message; every other error passes through unchanged.
 */
export function describeCommentError(err: unknown): unknown {
  if (err instanceof ProductboardApiError && err.status === 404) {
    const details = err.details as { errors?: Array<{ code?: string }> } | undefined;
    if (details?.errors?.[0]?.code === "route.notFound") {
      return new ProductboardApiError({
        status: 404,
        message:
          "Productboard no longer accepts comments on this undocumented endpoint (POST /v2/notes/{id}/comments returned route.notFound).",
        details: err.details,
      });
    }
  }
  return err;
}

/** Maximum notes scanned by search_notes when it has to post-filter on tags client-side. */
export const ALLTAGS_SCAN_CAP = 2000;

export interface NoteSearchArgs {
  term?: string;
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  ownerEmail?: string;
  tags?: string[];
  archived?: boolean;
  processed?: boolean;
  source?: string;
  companyId?: string;
  featureId?: string;
}

/** Build the V2 POST /notes/search body. `tags` is an OR filter (V2 has no AND). */
export function buildNoteSearchBody(args: NoteSearchArgs): {
  data: { search?: { query: string }; filter: Record<string, any> };
} {
  const filter: Record<string, any> = {};
  if (args.createdFrom || args.createdTo) {
    filter.createdAt = {
      ...(args.createdFrom ? { from: args.createdFrom } : {}),
      ...(args.createdTo ? { to: args.createdTo } : {}),
    };
  }
  if (args.updatedFrom || args.updatedTo) {
    filter.updatedAt = {
      ...(args.updatedFrom ? { from: args.updatedFrom } : {}),
      ...(args.updatedTo ? { to: args.updatedTo } : {}),
    };
  }
  const fields: Record<string, unknown> = {};
  if (args.ownerEmail) fields.owner = [{ email: args.ownerEmail }];
  if (args.tags?.length) fields.tag = args.tags.map((name) => ({ name }));
  // Default archived=false unless caller explicitly opts in.
  fields.archived = args.archived ?? false;
  if (args.processed !== undefined) fields.processed = args.processed;
  filter.fields = fields;

  if (args.source) filter.metadata = { source: [{ system: args.source }] };

  const relationships: Record<string, unknown> = {};
  if (args.companyId) relationships.customer = [{ id: args.companyId }];
  if (args.featureId) relationships.link = [{ id: args.featureId }];
  if (Object.keys(relationships).length) filter.relationships = relationships;

  return {
    data: {
      ...(args.term ? { search: { query: args.term } } : {}),
      filter,
    },
  };
}

function noteTagNames(note: Note): Set<string> {
  const tags = (note?.fields as { tags?: Array<{ name?: string }> } | undefined)?.tags;
  const names = new Set<string>();
  if (Array.isArray(tags)) {
    for (const t of tags) if (typeof t?.name === "string") names.add(t.name.toLowerCase());
  }
  return names;
}

/** True when the note carries every tag in `tags` (case-insensitive name match). */
export function hasAllTags(note: Note, tags: string[]): boolean {
  const names = noteTagNames(note);
  return tags.every((t) => names.has(t.toLowerCase()));
}

/** Client-side post-filter is needed only when V2's OR-only tag filter is not enough. */
export function needsTagPostFilter(allTags: string[], anyTag: string[]): boolean {
  return allTags.length >= 2 || (allTags.length >= 1 && anyTag.length >= 1);
}

/** All of `allTags` AND (no `anyTag` OR at least one of `anyTag`). */
export function matchesTagQuery(note: Note, allTags: string[], anyTag: string[]): boolean {
  if (!hasAllTags(note, allTags)) return false;
  if (anyTag.length === 0) return true;
  const names = noteTagNames(note);
  return anyTag.some((t) => names.has(t.toLowerCase()));
}

/** One page of V2 POST /notes/search. */
export interface NoteSearchPage {
  data: Note[];
  links?: { next?: string };
}

export interface CollectSearchOptions {
  /** Path (or absolute URL) of the first page. */
  firstPath: string;
  /** Number of notes to return. */
  limit: number;
  /** Client-side filter; when set, paging is bounded by `scanCap`. */
  postFilter?: (n: Note) => boolean;
  /** Maximum notes scanned while post-filtering. Defaults to ALLTAGS_SCAN_CAP. */
  scanCap?: number;
}

export interface CollectSearchResult {
  /** Matches, trimmed to `limit`. */
  notes: Note[];
  /** Cursor of the page after the last one fetched; only set when `limit` was reached. */
  nextCursor?: string;
  /** True when post-filtering stopped at `scanCap` with more pages left and fewer than `limit` matches. */
  capHit: boolean;
  /** Notes fetched (before post-filtering). */
  scanned: number;
}

/**
 * Auto-paginate a note search until `limit` matches are collected, the results
 * run out, a page comes back empty (even with `links.next`), or, when
 * post-filtering, `scanCap` notes have been scanned. Matches beyond `limit` on
 * the last page are dropped (trim-to-limit; the returned cursor points at the
 * following page). `fetchPage` is injected so the loop can be tested.
 */
export async function collectSearchResults(
  fetchPage: (path: string) => Promise<NoteSearchPage>,
  opts: CollectSearchOptions
): Promise<CollectSearchResult> {
  const { limit, postFilter } = opts;
  const scanCap = opts.scanCap ?? ALLTAGS_SCAN_CAP;
  const matched: Note[] = [];
  let scanned = 0;
  let currentPath = opts.firstPath;
  let lastNext: string | undefined;

  while (matched.length < limit) {
    const resp = await fetchPage(currentPath);
    const page = resp.data ?? [];
    scanned += page.length;
    if (page.length === 0) break; // empty page: stop even if links.next is present
    if (postFilter) {
      for (const n of page) if (postFilter(n)) matched.push(n);
    } else {
      matched.push(...page);
    }
    lastNext = resp.links?.next;
    if (!lastNext || matched.length >= limit) break;
    if (postFilter && scanned >= scanCap) break;
    currentPath = lastNext;
  }

  let nextCursor: string | undefined;
  if (lastNext && matched.length >= limit) {
    try {
      nextCursor = new URL(lastNext).searchParams.get("pageCursor") ?? undefined;
    } catch { /* ignore */ }
  }

  return {
    notes: matched.slice(0, limit),
    nextCursor,
    capHit: !!postFilter && matched.length < limit && !!lastNext && scanned >= scanCap,
    scanned,
  };
}

export function registerNoteTools(server: McpServer) {
  server.tool(
    "list_notes",
    "List Productboard notes (also known as insights) with pagination and optional filters. Sorted by creation date (newest first). DEFAULT: returns processed + unprocessed notes that are NOT archived. To include archived notes set archived=true; to fetch only archived notes set archived=true and omit processed (v2 quirk: archived notes always report processed=false).",
    {
      archived: z.boolean().optional().describe("Filter by archived status. Default: false (archived notes are hidden). Set true to include or to fetch only archived notes."),
      processed: z.boolean().optional().describe("Filter by processed status (true=processed, false=unprocessed). Default: both."),
      ownerEmail: z.string().optional().describe("Filter by owner email. Requires members:pii:read scope on the access token."),
      creatorEmail: z.string().optional().describe("Filter by creator email. Requires members:pii:read scope on the access token."),
      createdFrom: z.string().optional().describe("Filter notes created after this ISO 8601 date"),
      createdTo: z.string().optional().describe("Filter notes created before this ISO 8601 date"),
      updatedFrom: z.string().optional().describe("Filter notes updated after this ISO 8601 date"),
      updatedTo: z.string().optional().describe("Filter notes updated before this ISO 8601 date"),
      limit: z
        .number()
        .min(1)
        .max(500)
        .default(25)
        .describe("Number of results (default 25, max 500)"),
      sourceSystem: z
        .string()
        .optional()
        .describe("Filter by metadata.source.system (v2 equivalent of v1 source.origin)."),
      sourceRecordId: z
        .string()
        .optional()
        .describe("Filter by metadata.source.recordId"),
      pageCursor: z
        .string()
        .optional()
        .describe("Pagination cursor from previous response"),
    },
    async ({ archived, processed, ownerEmail, creatorEmail, createdFrom, createdTo, updatedFrom, updatedTo, sourceSystem, sourceRecordId, limit, pageCursor }) => {
      try {
        const params: Record<string, string | number | boolean | undefined> = {};
        // Default: hide archived notes unless caller explicitly opts in.
        params.archived = archived ?? false;
        if (processed !== undefined) params.processed = processed;
        if (ownerEmail) params["owner[email]"] = ownerEmail;
        if (creatorEmail) params["creator[email]"] = creatorEmail;
        if (createdFrom) params.createdFrom = createdFrom;
        if (createdTo) params.createdTo = createdTo;
        if (updatedFrom) params.updatedFrom = updatedFrom;
        if (updatedTo) params.updatedTo = updatedTo;
        if (sourceSystem) params["metadata[source][system]"] = sourceSystem;
        if (sourceRecordId) params["metadata[source][recordId]"] = sourceRecordId;
        if (pageCursor) params.pageCursor = pageCursor;

        const result = await paginatedRequest<Note>("/notes", params, limit);
        return toolResult({
          notes: result.data,
          count: result.data.length,
          nextPageCursor: result.nextPageCursor,
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "get_note",
    "Get a single Productboard note by its UUID.",
    {
      id: z.string().describe("Note UUID"),
    },
    async ({ id }) => {
      try {
        const response = await apiRequest<{ data: Note }>("GET", `/notes/${id}`);
        return toolResult(response.data ?? response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "create_note",
    "Create a new Productboard note (insight). Call get_note_configurations first to discover available fields and note types (simple, conversation).",
    {
      type: z
        .enum(["simple", "conversation"])
        .describe("Note type (simple or conversation). Opportunity notes cannot be created via API."),
      fields: z
        .record(z.string(), z.unknown())
        .describe("Note field values. 'name' is required. Use get_note_configurations to discover all fields."),
      relationships: z
        .array(
          z.object({
            type: z.string().describe("Relationship type ('customer' or 'link')"),
            target: z.object({
              id: z.string().describe("Target UUID"),
              type: z.string().optional().describe("Target type (user, company for customer; entity type for link)"),
            }),
          })
        )
        .optional()
        .describe("Optional relationships to create with the note"),
    },
    async ({ type, fields, relationships }) => {
      try {
        const body: Record<string, unknown> = { type, fields };
        if (relationships) body.relationships = relationships;
        const response = await apiRequest<unknown>("POST", "/notes", { data: body });
        return toolResult(response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "update_note",
    "Update an existing Productboard note. Use 'fields' for simple replacement or 'patch' for granular operations (set, clear, addItems, removeItems).",
    {
      id: z.string().describe("Note UUID to update"),
      fields: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Fields to replace. Mutually exclusive with patch."),
      patch: z
        .array(
          z.object({
            op: z.enum(["set", "clear", "addItems", "removeItems"]).describe("Patch operation"),
            path: z.string().describe("Field path (e.g. 'owner', 'tags')"),
            value: z.unknown().optional().describe("Value for set/addItems/removeItems"),
          })
        )
        .optional()
        .describe("Granular patch operations. Mutually exclusive with fields."),
    },
    async ({ id, fields, patch }) => {
      try {
        let data: unknown;
        if (patch) {
          data = { patch };
        } else if (fields) {
          data = { fields };
        } else {
          return toolError(new Error("Provide either 'fields' or 'patch' to update"));
        }
        const response = await apiRequest<unknown>("PATCH", `/notes/${id}`, { data });
        return toolResult(response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "delete_note",
    "Permanently delete a Productboard note. This cannot be undone.",
    {
      id: z.string().describe("Note UUID to delete"),
    },
    async ({ id }) => {
      try {
        await apiRequest<void>("DELETE", `/notes/${id}`);
        return toolResult({ deleted: true, id });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "get_note_relationships",
    "Get relationships for a Productboard note (linked customers, entities, etc.).",
    {
      noteId: z.string().describe("Note UUID"),
    },
    async ({ noteId }) => {
      try {
        const response = await apiRequest<unknown>("GET", `/notes/${noteId}/relationships`);
        return toolResult(response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "create_note_relationship",
    "Link a Productboard note to a customer (user/company) or entity. For customer relationships, this replaces any existing customer link.",
    {
      noteId: z.string().describe("Note UUID"),
      targetId: z.string().describe("Target entity or customer UUID"),
      type: z
        .enum(["customer", "link"])
        .describe("Relationship type: 'customer' (user/company) or 'link' (entity)"),
      targetType: z
        .string()
        .optional()
        .describe("Target type (e.g. 'user', 'company' for customer; entity type for link)"),
    },
    async ({ noteId, targetId, type, targetType }) => {
      try {
        const target: Record<string, string> = { id: targetId };
        if (targetType) target.type = targetType;
        const response = await apiRequest<unknown>(
          "POST",
          `/notes/${noteId}/relationships`,
          { data: { type, target } }
        );
        return toolResult(response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "set_note_customer",
    "Set or replace the customer relationship on a note. Only accepts user or company targets.",
    {
      noteId: z.string().describe("Note UUID"),
      customerId: z.string().describe("Customer UUID (user or company)"),
      customerType: z.enum(["user", "company"]).describe("Customer type"),
    },
    async ({ noteId, customerId, customerType }) => {
      try {
        const response = await apiRequest<unknown>(
          "PUT",
          `/notes/${noteId}/relationships/customer`,
          { data: { target: { id: customerId, type: customerType } } }
        );
        return toolResult(response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "delete_note_relationship",
    "Remove a relationship from a Productboard note.",
    {
      noteId: z.string().describe("Note UUID"),
      targetType: z.enum(["customer", "link"]).describe("Relationship type to delete"),
      targetId: z.string().describe("Target UUID"),
    },
    async ({ noteId, targetType, targetId }) => {
      try {
        await apiRequest<void>(
          "DELETE",
          `/notes/${noteId}/relationships/${targetType}/${targetId}`
        );
        return toolResult({ deleted: true, noteId, targetType, targetId });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "add_note_comment",
    "Add a comment to a Productboard note (feedback) via V2. Uses an undocumented Productboard endpoint that may change without notice. Comments are write-only: the API cannot list, read, edit or delete them. Requires notes:write (Contributors have it).",
    {
      noteId: z.string().describe("Note UUID"),
      content: z
        .string()
        .describe(
          "Comment body. Plain text (newlines kept), HTML (e.g. <strong>, <em>, <a>, <ul><li>) or Markdown (**bold**, _italic_, [link](url)) — all render in the Productboard UI."
        ),
    },
    async ({ noteId, content }) => {
      try {
        const response = await apiRequest<{ data?: { id?: string } } | undefined>(
          "POST",
          `/notes/${noteId}/comments`,
          { data: { content } }
        );
        // Undocumented endpoint: a changed response shape must not turn a posted
        // comment into an error (an LLM caller would retry and post it twice).
        return toolResult({ id: response?.data?.id ?? null, noteId, posted: true });
      } catch (error) {
        return toolError(describeCommentError(error));
      }
    }
  );

  // ── Search: V2 POST /notes/search (fulltext and multi-tag AND handled here) ──

  // Translate v1 `last` relative-window strings ("6m", "10d", "24h", "1h") to an
  // ISO-8601 absolute date suitable for v2 `updatedAt.from`. v1 `last` filters
  // notes created OR updated in the window; since updatedAt >= createdAt always,
  // `updatedAt.from` captures a tight superset.
  function relativeWindowToIso(spec: string): string | null {
    const match = spec.match(/^(\d+)([mdh])$/);
    if (!match) return null;
    const n = parseInt(match[1], 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    const d = new Date();
    switch (match[2]) {
      case "m": d.setMonth(d.getMonth() - n); break;
      case "d": d.setDate(d.getDate() - n); break;
      case "h": d.setHours(d.getHours() - n); break;
      default: return null;
    }
    return d.toISOString();
  }

  server.tool(
    "search_notes",
    "Search Productboard notes (insights) via V2 POST /notes/search. Supports fulltext (term), date ranges, owner, source, tags, linked company/feature, archived and processed filters. Use list_notes instead when you only need plain pagination without search. The `last` relative time window (e.g. '6m', '10d') is translated to V2 updatedAt.from automatically. Response: {apiVersion: \"v2\", notes: [{id, type, links{self,html}, fields{...}, relationships{...}}], count, nextPageCursor}. DEFAULT: hides archived notes — set archived=true to include. Fulltext availability can be gated per workspace; API errors are passed through unchanged.",
    {
      term: z.string().optional().describe("Fulltext search across feedback title and content (V2 `data.search.query`)."),
      last: z.string().optional().describe("Relative time window: '6m', '10d', '24h', '1h'. Translated to V2 updatedAt.from automatically. If you also pass updatedFrom, the explicit updatedFrom wins."),
      createdFrom: z.string().optional().describe("ISO 8601 date-time — notes created on/after"),
      createdTo: z.string().optional().describe("ISO 8601 date-time — notes created on/before"),
      updatedFrom: z.string().optional().describe("ISO 8601 date-time — notes updated on/after"),
      updatedTo: z.string().optional().describe("ISO 8601 date-time — notes updated on/before"),
      featureId: z.string().optional().describe("Notes linked to this feature UUID"),
      companyId: z.string().optional().describe("Notes linked to this company (user/company) UUID"),
      ownerEmail: z.string().optional().describe("Filter by owner email. Requires members:pii:read scope."),
      source: z.string().optional().describe("Filter by source system (V2 metadata.source.system)"),
      anyTag: z.array(z.string()).optional().describe("Notes matching ANY of these tags (OR logic)"),
      allTags: z.array(z.string()).optional().describe("Notes matching ALL of these tags. AND logic, applied client-side over V2 OR results."),
      archived: z.boolean().optional().describe("Filter by archived status. Default: false (archived notes hidden)."),
      processed: z.boolean().optional().describe("Filter by processed status (true=processed, false=unprocessed). Default: both."),
      limit: z.number().min(1).max(2000).default(25).describe("Max results (default 25, max 2000)"),
      pageCursor: z.string().optional().describe("Pagination cursor from previous response"),
    },
    async ({ term, last, createdFrom, createdTo, updatedFrom, updatedTo, featureId, companyId, ownerEmail, source, anyTag, allTags, archived, processed, limit, pageCursor }) => {
      try {
        const translatedLast = last ? relativeWindowToIso(last) : null;
        const anyTagList = anyTag ?? [];
        const allTagsList = allTags ?? [];

        // V2 tag filter is OR-only: request the union, then AND client-side when needed.
        const body = buildNoteSearchBody({
          term,
          createdFrom,
          createdTo,
          // Use explicit updatedFrom if given; otherwise fall back to translated `last` window.
          updatedFrom: updatedFrom ?? translatedLast ?? undefined,
          updatedTo,
          ownerEmail,
          tags: [...anyTagList, ...allTagsList],
          archived,
          processed,
          source,
          companyId,
          featureId,
        });
        const postFilter = needsTagPostFilter(allTagsList, anyTagList);

        // Auto-paginate v2 POST /notes/search until `limit` matches (or the scan cap when post-filtering).
        const result = await collectSearchResults(
          (path) => apiRequest<NoteSearchPage>("POST", path, body),
          {
            firstPath:
              "/notes/search" + (pageCursor ? `?pageCursor=${encodeURIComponent(pageCursor)}` : ""),
            limit,
            postFilter: postFilter
              ? (n) => matchesTagQuery(n, allTagsList, anyTagList)
              : undefined,
          }
        );

        const warnings: string[] = [];
        if (last && !translatedLast) {
          warnings.push(
            `\`last\` value '${last}' did not match the expected format (e.g. '6m', '10d', '24h') and was ignored; pass updatedFrom directly.`
          );
        }
        if (translatedLast && !updatedFrom) {
          warnings.push(
            `\`last\`='${last}' was translated to updatedFrom='${translatedLast}'. ` +
              `Prefer passing updatedFrom directly.`
          );
        }
        if (result.capHit) {
          warnings.push(
            `Scanned ${ALLTAGS_SCAN_CAP} notes for allTags matches; narrow the query (dates, owner) for complete results.`
          );
        }

        return toolResult({
          apiVersion: "v2",
          notes: result.notes,
          count: result.notes.length,
          nextPageCursor: result.nextCursor,
          ...(warnings.length ? { _warnings: warnings } : {}),
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "list_all_notes",
    "Bulk-fetch Productboard notes via V2 API with auto-pagination (~100/page). Safety limit: 5000 notes max. DEFAULT: returns processed + unprocessed notes that are NOT archived. To include archived notes set archived=true. V2 response shape: each note has top-level {id, type, links{self,html}, fields{...}, relationships{...}, createdAt, updatedAt, metadata}. NOTE: v2 no longer returns followers[], embedded comments, totalResults, or features[].importance. Use links.html in place of v1 displayUrl. Linked features are now under /notes/{id}/relationships (not inline) — use get_note_relationships per note if you need them.",
    {
      createdFrom: z.string().optional().describe("ISO 8601 date-time — notes created on/after (inclusive)"),
      createdTo: z.string().optional().describe("ISO 8601 date-time — notes created on/before (inclusive)"),
      updatedFrom: z.string().optional().describe("ISO 8601 date-time — notes updated on/after (inclusive)"),
      updatedTo: z.string().optional().describe("ISO 8601 date-time — notes updated on/before (inclusive)"),
      ownerEmail: z.string().optional().describe("Filter by owner email. Requires members:pii:read scope on the access token."),
      processed: z
        .boolean()
        .optional()
        .describe("Filter by processed status (true=processed, false=unprocessed). Default: both."),
      archived: z.boolean().optional().describe("Filter by archived status. Default: false (archived notes are hidden). Set true to include or to fetch only archived notes."),
      sourceSystem: z
        .string()
        .optional()
        .describe("Filter by metadata.source.system (v2 equivalent of v1 source.origin). NOTE: source metadata may be empty during the v1→v2 transition; use only if you've verified data is populated for your workspace."),
      sourceRecordId: z.string().optional().describe("Filter by metadata.source.recordId."),
      limit: z.number().min(1).max(5000).default(5000).describe("Safety limit (default 5000)"),
    },
    async ({ createdFrom, createdTo, updatedFrom, updatedTo, ownerEmail, processed, archived, sourceSystem, sourceRecordId, limit }) => {
      try {
        const params: Record<string, string | number | boolean | undefined> = {};
        if (createdFrom) params.createdFrom = createdFrom;
        if (createdTo) params.createdTo = createdTo;
        if (updatedFrom) params.updatedFrom = updatedFrom;
        if (updatedTo) params.updatedTo = updatedTo;
        if (ownerEmail) params["owner[email]"] = ownerEmail;
        if (sourceSystem) params["metadata[source][system]"] = sourceSystem;
        if (sourceRecordId) params["metadata[source][recordId]"] = sourceRecordId;

        // Default: hide archived notes unless caller explicitly opts in.
        params.archived = archived ?? false;
        if (processed !== undefined) params.processed = processed;

        const result = await paginatedRequest<Note>("/notes", params, limit);
        return toolResult({
          notes: result.data,
          count: result.data.length,
          nextPageCursor: result.nextPageCursor,
        });
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "get_note_v1",
    "DEPRECATED: use get_note instead. Kept as an alias for backwards compatibility during the V1→V2 migration. Now calls v2 GET /notes/{id} (same as get_note). V1-only fields no longer available: followers[], embedded comments[], features[].importance. The v1 displayUrl is now exposed as links.html on the returned note. Removed in 3.0.0.",
    {
      id: z.string().describe("Note UUID"),
    },
    async ({ id }) => {
      try {
        const response = await apiRequest<{ data: Note }>("GET", `/notes/${id}`);
        return toolResult(response.data ?? response);
      } catch (error) {
        return toolError(error);
      }
    }
  );

  server.tool(
    "resolve_note",
    "Resolve a Productboard note from any identifier: UUID, numeric ID, web UI URL, or deep link. Returns the v2 note (with links.html — the web UI URL, equivalent to v1 displayUrl). For numeric IDs, scans up to 500 most-recent notes (~5 pages) matching against links.html. Includes archived notes in the scan.",
    {
      identifier: z.string().describe("UUID, numeric ID (e.g. '54080737'), web UI URL, or deep link (?d=notes%2F...)"),
    },
    async ({ identifier }) => {
      try {
        // UUID — direct v2 lookup
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (uuidRegex.test(identifier)) {
          const response = await apiRequest<{ data: Note }>("GET", `/notes/${identifier}`);
          return toolResult(response.data ?? response);
        }

        // Extract numeric ID from URL or raw number
        let numericId: string | null = null;

        if (identifier.startsWith("http")) {
          const pathMatch = identifier.match(/\/notes\/(\d+)/);
          if (pathMatch) numericId = pathMatch[1];

          if (!numericId) {
            try {
              const urlObj = new URL(identifier);
              const dParam = urlObj.searchParams.get("d");
              if (dParam) {
                const dMatch = decodeURIComponent(dParam).match(/notes\/(\d+)/);
                if (dMatch) numericId = dMatch[1];
              }
            } catch { /* not a valid URL */ }
          }
        } else if (/^\d+$/.test(identifier)) {
          numericId = identifier;
        }

        if (!numericId) {
          return toolError(new Error(
            `Cannot parse identifier: "${identifier}". Expected UUID, numeric ID, web UI URL, or deep link.`
          ));
        }

        // Scan v2 listnotes for a note whose links.html contains /notes/{numericId}.
        // v2 has no direct URL/numeric-ID filter, so scan recent pages. Don't pass
        // `archived` — Productboard's v2 GET /notes default (when the param is omitted)
        // returns BOTH archived and non-archived; passing `archived=true` would
        // strict-filter to archived-only and miss the common case.
        const targetPattern = `/notes/${numericId}`;
        const MAX_NOTES = 500;
        const scan = await paginatedRequest<Note>("/notes", undefined, MAX_NOTES);
        const match = scan.data.find((n) => n.links?.html?.includes(targetPattern));
        if (match) {
          return toolResult({ ...match, numericId });
        }

        return toolError(new Error(
          `Note with numeric ID ${numericId} not found within ${MAX_NOTES} most recent notes. Try using the UUID instead.`
        ));
      } catch (error) {
        return toolError(error);
      }
    }
  );
}
