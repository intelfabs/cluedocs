#!/usr/bin/env node
/**
 * Verify that a release tag matches every ClueDocs-owned version declaration.
 * Usage: node scripts/verify-release-version.mjs v0.2.2
 */
import fs from "node:fs";

const tag = process.argv[2];
if (!tag || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
  console.error("Usage: node scripts/verify-release-version.mjs vX.Y.Z");
  process.exit(1);
}
const version = tag.slice(1);
const read = (path) => fs.readFileSync(path, "utf8");
const packageJson = JSON.parse(read("package.json"));
const packageLock = JSON.parse(read("package-lock.json"));
const tauriConfig = JSON.parse(read("src-tauri/tauri.conf.json"));
const cargoWorkspace = read("Cargo.toml");
const workspaceVersion = cargoWorkspace.match(
  /\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m,
)?.[1];
const cargoLock = read("Cargo.lock");
const lockVersions = Object.fromEntries(
  [...cargoLock.matchAll(/^name = "(cluedocs(?:-cli|-core)?)"\r?\nversion = "([^"]+)"/gm)].map(
    ([, name, lockedVersion]) => [name, lockedVersion],
  ),
);

const checks = {
  "package.json version": packageJson.version,
  'package-lock.json "".version': packageLock.packages?.[""]?.version,
  "src-tauri/tauri.conf.json version": tauriConfig.version,
  "Cargo.toml workspace.package.version": workspaceVersion,
  "Cargo.lock cluedocs": lockVersions.cluedocs,
  "Cargo.lock cluedocs-cli": lockVersions["cluedocs-cli"],
  "Cargo.lock cluedocs-core": lockVersions["cluedocs-core"],
};

const mismatches = Object.entries(checks).filter(([, value]) => value !== version);
if (mismatches.length > 0) {
  console.error(`Release tag ${tag} does not match all version declarations (expected ${version}):`);
  for (const [name, value] of mismatches) {
    console.error(`  ${name}: ${value ?? "missing"}`);
  }
  process.exit(1);
}
console.log(`Release ${tag}: all ClueDocs version declarations are ${version}.`);
