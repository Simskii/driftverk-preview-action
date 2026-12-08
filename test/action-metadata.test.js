import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// GitHub evaluates ${{ }} in action.yml descriptions and fails to load the action.
test("action.yml descriptions contain no expressions", async () => {
  const text = await readFile(new URL("../action.yml", import.meta.url), "utf8");
  const offending = text.split("\n").filter(line => /^\s*description:/.test(line) && line.includes("${{"));
  assert.deepEqual(offending, []);
});
