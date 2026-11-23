import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildNoteSearchBody,
  hasAllTags,
  matchesTagQuery,
  needsTagPostFilter,
  ALLTAGS_SCAN_CAP,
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
