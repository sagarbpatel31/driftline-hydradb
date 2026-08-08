import { runBenchmark } from "../src/lib/benchmark";

const report = runBenchmark();

console.log(`Driftline benchmark · ${report.corpus.records} records · ${report.corpus.questions} questions`);
console.table(
  report.strategies.map((row) => ({
    policy: row.strategy,
    accuracy: `${Math.round(row.accuracy * 100)}%`,
    evidenceRecall: `${Math.round(row.evidenceRecall * 100)}%`,
    latencyMs: row.latencyMs,
    calls: row.calls,
    fast: row.fastCalls,
    thinking: row.thinkingCalls,
    costUnits: row.estimatedCost,
  })),
);

const failures = report.cases.flatMap((benchmarkCase) =>
  Object.values(benchmarkCase.results)
    .filter((result) => !result.correct)
    .map((result) => ({
      policy: result.strategy,
      question: benchmarkCase.questionId,
      accuracy: result.accuracy,
      evidenceRecall: result.evidenceRecall,
    })),
);

if (failures.length) {
  console.log("\nCases below full provenance-backed accuracy:");
  console.table(failures);
}

console.log("\nLatencies and costs are deterministic comparison units, not vendor billing or wall-clock measurements.");
