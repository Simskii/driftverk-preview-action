import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

test('redacts the passed secrets', () => {
  const out = redact('key=dvk_live_TESTSECRET token=TESTGHTOKEN', ['dvk_live_TESTSECRET', ' TESTGHTOKEN ']);
  assert.equal(out, 'key=[redacted] token=[redacted]');
});

test('ignores empty secrets', () => {
  assert.equal(redact('plain text', ['', '   ', undefined, null]), 'plain text');
});

test('redacts http and https URLs', () => {
  assert.equal(redact('see https://preview.acme.example/path?sig=abc and http://x.test'), 'see [redacted URL] and [redacted URL]');
});

test('redacts known token prefixes', () => {
  const out = redact('a ghp_TESTSECRET b github_pat_TEST_SECRET c dvk_live_TESTSECRET d ghs_TESTSECRET');
  assert.equal(out, 'a [redacted] b [redacted] c [redacted] d [redacted]');
});

test('redacts Bearer credentials', () => {
  assert.equal(redact('Authorization: Bearer abc.def-123, next'), 'Authorization: Bearer [redacted], next');
  assert.equal(redact('bearer xyz'), 'Bearer [redacted]');
});

test('strips control characters', () => {
  assert.equal(redact('line1\r\nline2\x00\x07x\x7fy'), 'line1 line2 x y');
});

test('caps the length at 240 characters', () => {
  assert.equal(redact('a'.repeat(500)).length, 240);
});

test('stringifies non-string values', () => {
  assert.equal(redact(42), '42');
});
