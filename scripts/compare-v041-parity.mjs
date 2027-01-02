#!/usr/bin/env node
/**
 * Compare two v0.4.1 evidence-harness parity dumps.
 * Usage: node scripts/compare-v041-parity.mjs before.json after.json
 */
import assert from "node:assert/strict";
import fs from "node:fs";

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("Usage: node scripts/compare-v041-parity.mjs <before.json> <after.json>");
  process.exit(2);
}
const before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
const after = JSON.parse(fs.readFileSync(afterPath, "utf8"));
const beforeNames = Object.keys(before.cases ?? {});
const afterNames = Object.keys(after.cases ?? {});
assert.deepEqual(afterNames, beforeNames, "case names/count must match");
let failed = 0;
for (const name of beforeNames) {
  try {
    assert.deepStrictEqual(after.cases[name], before.cases[name]);
    const value = before.cases[name].result;
    console.log(
      `ok   ${name}: ${value.matchedDocumentCount} documents, ${value.totalOccurrences} matches, ${value.matchedLocationCount} locations`,
    );
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: full ordered stage result differs`);
    console.error(error.message.split("\n").slice(0, 12).join("\n"));
  }
}
if (failed > 0) {
  console.error(`Parity failed in ${failed} of ${beforeNames.length} cases.`);
  process.exit(1);
}
console.log(`Parity passed: ${beforeNames.length} cases are deeply identical (all ordered documents, locations, occurrences, excerpts, owners and totals).`);
