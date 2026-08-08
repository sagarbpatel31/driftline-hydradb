import { describe, expect, it } from "vitest";

import {
  BENCHMARK_GENERATED_AT,
  runBenchmark,
  scoreFactAccuracy,
} from "../src/lib/benchmark";
import { GOLDEN_QUESTIONS } from "../src/lib/fixtures";
import { investigate } from "../src/lib/retrieval";

describe("retrieval benchmark", () => {
  it("is deterministic and reports all requested metrics", () => {
    const first = runBenchmark();
    const second = runBenchmark();

    expect(first).toEqual(second);
    expect(first.generatedAt).toBe(BENCHMARK_GENERATED_AT);
    expect(first.cases).toHaveLength(GOLDEN_QUESTIONS.length);
    expect(first.strategies.map((item) => item.strategy)).toEqual([
      "fast",
      "thinking",
      "adaptive",
    ]);
    for (const summary of first.strategies) {
      expect(summary).toEqual(
        expect.objectContaining({
          accuracy: expect.any(Number),
          evidenceRecall: expect.any(Number),
          latencyMs: expect.any(Number),
          calls: expect.any(Number),
          fastCalls: expect.any(Number),
          thinkingCalls: expect.any(Number),
          estimatedCost: expect.any(Number),
        })
      );
    }
  });

  it("shows adaptive matching thinking accuracy with selective cost", () => {
    const report = runBenchmark();
    const fast = report.strategies.find((item) => item.strategy === "fast")!;
    const thinking = report.strategies.find((item) => item.strategy === "thinking")!;
    const adaptive = report.strategies.find((item) => item.strategy === "adaptive")!;

    expect(adaptive.accuracy).toBe(thinking.accuracy);
    expect(adaptive.evidenceRecall).toBe(thinking.evidenceRecall);
    expect(adaptive.accuracy).toBeGreaterThan(fast.accuracy);
    expect(adaptive.thinkingCalls).toBeLessThan(thinking.thinkingCalls);
    expect(adaptive.estimatedCost).toBeLessThan(thinking.estimatedCost);
    expect(adaptive.latencyMs).toBeLessThan(thinking.latencyMs);
    expect(adaptive.escalationRate).toBeGreaterThan(0);
    expect(adaptive.escalationRate).toBeLessThan(1);
    expect(report.recommendedStrategy).toBe("adaptive");
  });

  it("scores facts only when their required provenance was retrieved", () => {
    const question = GOLDEN_QUESTIONS[0];
    const fast = investigate(question.question, "fast");
    const thinking = investigate(question.question, "thinking");

    expect(scoreFactAccuracy(question, fast)).toBeLessThan(1);
    expect(scoreFactAccuracy(question, thinking)).toBe(1);
  });
});
