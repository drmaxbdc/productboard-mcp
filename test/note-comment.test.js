import { test } from "node:test";
import assert from "node:assert/strict";
import { describeCommentError } from "../build/tools/note-tools.js";
import { ProductboardApiError } from "../build/utils.js";

test("describeCommentError: 404 route.notFound gets the specific message", () => {
  const err = new ProductboardApiError({
    status: 404,
    message: "Not found",
    details: { errors: [{ code: "route.notFound" }] },
  });
  const out = describeCommentError(err);
  assert.ok(out instanceof ProductboardApiError);
  assert.equal(out.status, 404);
  assert.match(out.message, /no longer accepts comments on this undocumented endpoint/);
  assert.match(out.message, /route\.notFound/);
});

test("describeCommentError: other 404s and other statuses pass through unchanged", () => {
  const other404 = new ProductboardApiError({
    status: 404,
    message: "Note not found",
    details: { errors: [{ code: "resource.notFound" }] },
  });
  assert.equal(describeCommentError(other404), other404);
  const bad = new ProductboardApiError({ status: 400, message: "bad", details: { errors: [{ code: "route.notFound" }] } });
  assert.equal(describeCommentError(bad), bad);
  const plain = new Error("boom");
  assert.equal(describeCommentError(plain), plain);
});
