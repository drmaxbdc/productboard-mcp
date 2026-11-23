import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildNoteSearchBody,
  hasAllTags,
  matchesTagQuery,
  needsTagPostFilter,
  ALLTAGS_SCAN_CAP,
  collectSearchResults,
} from "../build/tools/note-tools.js";

test("buildNoteSearchBody: term maps to data.search.query", () => {
  const body = buildNoteSearchBody({ term: "frequency capping" });
  assert.deepEqual(body.data.search, { query: "frequency capping" });
});

test("buildNoteSearchBody: no term means no data.search", () => {
  const body = buildNoteSearchBody({});
  assert.equal(body.data.search, undefined);
  assert.equal("search" in body.data, false);
});

test("buildNoteSearchBody: archived defaults to false", () => {
  assert.equal(buildNoteSearchBody({}).data.filter.fields.archived, false);
  assert.equal(buildNoteSearchBody({ archived: true }).data.filter.fields.archived, true);
});

test("buildNoteSearchBody: tags become an OR name filter", () => {
  const body = buildNoteSearchBody({ tags: ["a", "b"] });
  assert.deepEqual(body.data.filter.fields.tag, [{ name: "a" }, { name: "b" }]);
});

test("buildNoteSearchBody: keeps the existing filter wire format", () => {
  const body = buildNoteSearchBody({
    createdFrom: "2026-01-01T00:00:00Z",
    updatedTo: "2026-02-01T00:00:00Z",
    ownerEmail: "o@x.com",
    processed: true,
    source: "slack",
    companyId: "c1",
    featureId: "f1",
  });
  assert.deepEqual(body.data.filter, {
    createdAt: { from: "2026-01-01T00:00:00Z" },
    updatedAt: { to: "2026-02-01T00:00:00Z" },
    fields: { owner: [{ email: "o@x.com" }], archived: false, processed: true },
    metadata: { source: [{ system: "slack" }] },
    relationships: { customer: [{ id: "c1" }], link: [{ id: "f1" }] },
  });
});

test("hasAllTags: case-insensitive match on fields.tags[].name", () => {
  const note = { fields: { tags: [{ name: "A" }, { name: "b" }] } };
  assert.equal(hasAllTags(note, ["a", "B"]), true);
  assert.equal(hasAllTags(note, ["a", "c"]), false);
});

test("hasAllTags: note without tags is defensive", () => {
  assert.equal(hasAllTags({ fields: {} }, ["a"]), false);
  assert.equal(hasAllTags({ fields: {} }, []), true);
  assert.equal(hasAllTags({}, ["a"]), false);
});

test("needsTagPostFilter: ruled semantics", () => {
  assert.equal(needsTagPostFilter([], []), false);
  assert.equal(needsTagPostFilter(["a"], []), false);
  assert.equal(needsTagPostFilter(["a", "b"], []), true);
  assert.equal(needsTagPostFilter(["a"], ["x"]), true);
  assert.equal(needsTagPostFilter([], ["x", "y"]), false);
});

test("matchesTagQuery: all allTags AND at least one anyTag", () => {
  const note = { fields: { tags: [{ name: "a" }, { name: "X" }] } };
  assert.equal(matchesTagQuery(note, ["a"], ["x", "y"]), true);
  assert.equal(matchesTagQuery(note, ["a"], ["y"]), false);
  assert.equal(matchesTagQuery(note, ["a", "b"], []), false);
  assert.equal(matchesTagQuery(note, ["a"], []), true);
});

test("ALLTAGS_SCAN_CAP is 2000", () => {
  assert.equal(ALLTAGS_SCAN_CAP, 2000);
});

const BASE = "https://api.productboard.com/v2/notes/search";

/** Fake page fetcher: pages[i] is served for path i (first path, then each links.next). */
function fakePages(pages) {
  const calls = [];
  const fetchPage = async (path) => {
    calls.push(path);
    const i = calls.length - 1;
    const page = pages[i];
    const next = i + 1 < pages.length ? `${BASE}?pageCursor=c${i + 1}` : undefined;
    return { data: page, ...(next ? { links: { next } } : {}) };
  };
  return { fetchPage, calls };
}

const notes = (prefix, n, tags = []) =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, fields: { tags: tags.map((name) => ({ name })) } }));

test("collectSearchResults: limit reached across pages trims and returns the next cursor", async () => {
  const { fetchPage, calls } = fakePages([notes("a", 3), notes("b", 3), notes("c", 3)]);
  const r = await collectSearchResults(fetchPage, { firstPath: "/notes/search", limit: 5 });
  assert.deepEqual(r.notes.map((n) => n.id), ["a0", "a1", "a2", "b0", "b1"]);
  assert.equal(r.nextCursor, "c2");
  assert.equal(r.capHit, false);
  assert.equal(r.scanned, 6);
  assert.deepEqual(calls, ["/notes/search", `${BASE}?pageCursor=c1`]);
});

test("collectSearchResults: no cursor when results run out before the limit", async () => {
  const { fetchPage } = fakePages([notes("a", 2), notes("b", 2)]);
  const r = await collectSearchResults(fetchPage, { firstPath: "/notes/search", limit: 10 });
  assert.equal(r.notes.length, 4);
  assert.equal(r.nextCursor, undefined);
  assert.equal(r.capHit, false);
});

test("collectSearchResults: post-filter hitting the scan cap reports capHit and no cursor", async () => {
  const pages = [notes("a", 2, ["x"]), notes("b", 2), notes("c", 2), notes("d", 2, ["x"])];
  const { fetchPage, calls } = fakePages(pages);
  const r = await collectSearchResults(fetchPage, {
    firstPath: "/notes/search",
    limit: 5,
    postFilter: (n) => n.fields.tags.some((t) => t.name === "x"),
    scanCap: 6,
  });
  assert.equal(r.capHit, true);
  assert.equal(r.nextCursor, undefined);
  assert.equal(r.scanned, 6);
  assert.deepEqual(r.notes.map((n) => n.id), ["a0", "a1"]);
  assert.equal(calls.length, 3);
});

test("collectSearchResults: scan cap applies only when post-filtering", async () => {
  const { fetchPage } = fakePages([notes("a", 2), notes("b", 2), notes("c", 2), notes("d", 2)]);
  const r = await collectSearchResults(fetchPage, { firstPath: "/notes/search", limit: 7, scanCap: 4 });
  assert.equal(r.notes.length, 7);
  assert.equal(r.capHit, false);
});

test("collectSearchResults: empty page stops even when links.next is present", async () => {
  const { fetchPage, calls } = fakePages([notes("a", 2), [], notes("c", 2)]);
  const r = await collectSearchResults(fetchPage, { firstPath: "/notes/search", limit: 10 });
  assert.equal(calls.length, 2);
  assert.deepEqual(r.notes.map((n) => n.id), ["a0", "a1"]);
  assert.equal(r.nextCursor, undefined);
  assert.equal(r.capHit, false);
});

test("collectSearchResults: default scan cap is ALLTAGS_SCAN_CAP", async () => {
  const big = Array.from({ length: 30 }, (_, i) => notes(`p${i}-`, 100));
  const { fetchPage, calls } = fakePages(big);
  const r = await collectSearchResults(fetchPage, {
    firstPath: "/notes/search",
    limit: 5,
    postFilter: () => false,
  });
  assert.equal(r.scanned, ALLTAGS_SCAN_CAP);
  assert.equal(calls.length, ALLTAGS_SCAN_CAP / 100);
  assert.equal(r.capHit, true);
});
