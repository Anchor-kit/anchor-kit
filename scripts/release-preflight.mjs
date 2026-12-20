#!/usr/bin/env node
/**
 * Read-only npm release preflight check.
 *
 * Verifies package.json release metadata and compares an intended release tag
 * (via --tag <tag>, TAG_NAME, or RELEASE_TAG) against package.json#version.
 * Requires no publishing credentials and performs no network or write calls.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseTagArg(argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--tag requires a value (for example: --tag v0.0.4-beta)");
      }
      return next.trim();
    }
    if (arg.startsWith("--tag=")) {
      const val = arg.slice("--tag=".length).trim();
      if (!val) {
        throw new Error("--tag requires a non-empty value");
      }
      return val;
    }
  }
  const fromEnv = (env.TAG_NAME || env.RELEASE_TAG || "").trim();
  return fromEnv || null;
}

export function runReleasePreflight({ pkgPath, tag } = {}) {
  const resolvedPkgPath = pkgPath || resolve(process.cwd(), "package.json");
  const pkg = JSON.parse(readFileSync(resolvedPkgPath, "utf8"));

  const errors = [];
  if (!pkg.name || typeof pkg.name !== "string") {
    errors.push("package.json is missing a valid name");
  }
  if (!pkg.version || typeof pkg.version !== "string") {
    errors.push("package.json is missing a valid version");
  }
  if (!pkg.publishConfig || pkg.publishConfig.access !== "public") {
    errors.push('package.json publishConfig.access must be "public"');
  }
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    errors.push("package.json must declare a non-empty files allowlist");
  }
  if (!pkg.main || !pkg.types) {
    errors.push("package.json must declare both main and types entry points");
  }

  const intendedTag = tag || `v${pkg.version}`;
  const tagVersion = intendedTag.startsWith("v") ? intendedTag.slice(1) : intendedTag;

  if (pkg.version && tagVersion !== pkg.version) {
    errors.push(
      `Release tag mismatch: intended tag "${intendedTag}" (version "${tagVersion}") does not match package.json version "${pkg.version}".`,
    );
  }

  return {
    ok: errors.length === 0,
    packageName: pkg.name,
    packageVersion: pkg.version,
    intendedTag,
    tagVersion,
    errors,
  };
}

function main() {
  let tag;
  try {
    tag = parseTagArg(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const result = runReleasePreflight({ tag });
  console.log(`Package:         ${result.packageName}`);
  console.log(`Package version: ${result.packageVersion}`);
  console.log(`Intended tag:    ${result.intendedTag}`);

  if (!result.ok) {
    for (const msg of result.errors) {
      console.error(`ERROR: ${msg}`);
    }
    process.exit(1);
  }

  console.log("Release preflight passed (read-only; no credentials used).");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
