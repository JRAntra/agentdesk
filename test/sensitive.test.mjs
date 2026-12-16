import { test } from "node:test";
import assert from "node:assert/strict";
import { sensitive } from "../src/util.mjs";

test("ordinary task identifiers in model output and patches are safe", () => {
  for (const text of [
    "task-multiselect-toolbar",
    '+  <div className="task-multiselect-toolbar">',
    ".task-bulk-edit-dialog-actions { display: flex; }",
    "src/task-selection-controller.mjs",
  ]) assert.doesNotMatch(text, sensitive);
});

test("standalone key prefixes and other sensitive values still block the entire response", () => {
  const suffix = "x".repeat(20);
  for (const prefix of ["sk-", "sk-ant-", "sk-proj-", "AIza", "ghp_", "github_pat_", "ya29.", "Bearer "]) {
    const sample = prefix + suffix;
    assert.match(sample, sensitive);
    assert.match('task-multiselect-toolbar\n+ const example = "' + sample + '";', sensitive);
  }
  for (const sample of ["password=" + suffix, "test" + "@example.invalid", "-----BEGIN " + "PRIVATE KEY-----"]) {
    assert.match(sample, sensitive);
  }
});
