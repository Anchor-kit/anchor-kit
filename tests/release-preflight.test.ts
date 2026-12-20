import { describe, expect, it } from "vitest";
import { parseTagArg, runReleasePreflight } from "../scripts/release-preflight.mjs";

describe("release-preflight", () => {
  it("passes when the intended tag matches package.json version", () => {
    const result = runReleasePreflight();
    expect(result.ok).toBe(true);
    expect(result.packageName).toBe("anchor-kit");
    expect(result.intendedTag).toBe(`v${result.packageVersion}`);
    expect(result.errors).toEqual([]);
  });

  it("passes with an explicit matching synthetic tag", () => {
    const baseline = runReleasePreflight();
    const result = runReleasePreflight({ tag: `v${baseline.packageVersion}` });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("reports a clear mismatch when the synthetic tag differs from package.json", () => {
    const result = runReleasePreflight({ tag: "v99.99.99" });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("v99.99.99") && e.includes(result.packageVersion))).toBe(true);
  });

  it("parses --tag flag and environment fallbacks", () => {
    expect(parseTagArg(["--tag", "v1.2.3"], {})).toBe("v1.2.3");
    expect(parseTagArg(["--tag=v1.2.4"], {})).toBe("v1.2.4");
    expect(parseTagArg([], { TAG_NAME: "v1.2.5" })).toBe("v1.2.5");
    expect(parseTagArg([], { RELEASE_TAG: "v1.2.6" })).toBe("v1.2.6");
    expect(parseTagArg([], {})).toBeNull();
  });
});
