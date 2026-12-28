import test from "node:test";
import assert from "node:assert/strict";
import { notModified } from "../src/conditional.ts";

const response = new Headers({
  etag: 'W/"abc123"',
  "last-modified": "Sun, 06 Nov 1994 08:49:37 GMT",
});

test("entity tags compare weakly, exactly and case sensitively", () => {
  for (const tag of ['W/"abc123"', '"abc123"', '"other", W/"abc123"', ', "other",, "abc123",', '*']) {
    assert.equal(notModified(new Headers({ "if-none-match": tag }), response), true, tag);
  }
  for (const tag of ['"ABC123"', '"abc1234"', 'W/"other"', '"*"', '', 'abc123']) {
    assert.equal(notModified(new Headers({ "if-none-match": tag }), response), false, tag);
  }
});

test("entity-tag list parsing keeps embedded commas inside quoted tags", () => {
  for (const tag of ['"other,abc123"', '"other, W/"abc123"', '"other,abc123", "different"']) {
    assert.equal(notModified(new Headers({ "if-none-match": tag }), response), false, tag);
  }
  assert.equal(notModified(new Headers({ "if-none-match": '"other,tag", W/"abc123"' }), response), true);
});

test("malformed entity-tag lists never report a match", () => {
  for (const tag of ['"abc123" "other"', '"abc123", garbage', '*, "abc123"', 'w/"abc123"', '"abc123", "unterminated']) {
    assert.equal(notModified(new Headers({ "if-none-match": tag }), response), false, tag);
  }
});

test("If-None-Match takes precedence even when empty, invalid or nonmatching", () => {
  for (const tag of ['', 'invalid', '"other"']) {
    assert.equal(notModified(new Headers({
      "if-none-match": tag,
      "if-modified-since": "Sun, 06 Nov 1994 08:49:37 GMT",
    }), response), false, tag);
  }
  assert.equal(notModified(new Headers({
    "if-none-match": '"abc123"', "if-modified-since": "invalid",
  }), response), true);
});

test("modification dates compare at HTTP second precision and accept all HTTP formats", () => {
  for (const date of [
    "Sun, 06 Nov 1994 08:49:37 GMT",
    "Sun, 06 Nov 1994 08:49:38 GMT",
    "Sunday, 06-Nov-94 08:49:37 GMT",
    "Sun Nov  6 08:49:37 1994",
  ]) {
    assert.equal(notModified(new Headers({ "if-modified-since": date }), response), true, date);
  }
  assert.equal(notModified(new Headers({ "if-modified-since": "Sun, 06 Nov 1994 08:49:36 GMT" }), response), false);
});

test("missing modification dates and invalid HTTP dates are ignored", () => {
  assert.equal(notModified(new Headers(), response), false);
  assert.equal(notModified(new Headers({ "if-modified-since": "Sun, 06 Nov 1994 08:49:37 GMT" }),
    new Headers({ etag: 'W/"abc123"' })), false);
  for (const date of [
    "invalid", "0", "2099-01-01T00:00:00Z", "Thu, 31 Feb 2099 00:00:00 GMT",
    "Sun, 06 Nov 2099 24:00:00 GMT", "Sun, 06 Nov 2099 08:49:37 UTC",
    "Sun, 06 Nov 1994 08:49:37 GMT, Sun, 06 Nov 2099 08:49:37 GMT",
  ]) {
    assert.equal(notModified(new Headers({ "if-modified-since": date }), response), false, date);
  }
});

test("asctime dates use UTC independently of the process timezone", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Pacific/Auckland";
  try {
    assert.equal(notModified(new Headers({ "if-modified-since": "Sun Nov  6 08:49:37 1994" }), response), true);
    assert.equal(notModified(new Headers({ "if-modified-since": "Sun Nov  6 08:49:36 1994" }), response), false);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("RFC 850 two-digit years use the fifty-year future limit", context => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-28T00:00:00Z") });
  assert.equal(notModified(new Headers({
    "if-modified-since": "Sunday, 06-Nov-75 08:49:37 GMT",
  }), response), true);
  assert.equal(notModified(new Headers({
    "if-modified-since": "Sunday, 06-Nov-77 08:49:37 GMT",
  }), response), false);
});
