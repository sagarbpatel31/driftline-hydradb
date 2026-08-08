import { describe, expect, it } from "vitest";

import { runBenchmark } from "../src/lib/benchmark";
import { DEFAULT_QUESTION } from "../src/lib/fixtures";
import { investigate } from "../src/lib/retrieval";
import { isBenchmarkReport, isInvestigationResult } from "../src/lib/validation";

describe("API response validation", () => {
  it("accepts complete investigation and benchmark payloads", () => {
    expect(isInvestigationResult(investigate(DEFAULT_QUESTION, "adaptive"))).toBe(true);
    expect(isBenchmarkReport(runBenchmark())).toBe(true);
  });

  it("rejects rendering-unsafe nested payloads", () => {
    expect(isInvestigationResult({ answer: "partial" })).toBe(false);
    expect(isBenchmarkReport({ cases: [{ results: {} }] })).toBe(false);
  });
});
