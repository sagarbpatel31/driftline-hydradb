import { FIXTURE_RECORDS, GOLDEN_QUESTIONS } from "./fixtures";
import { investigate } from "./retrieval";
import type {
  BenchmarkCase,
  BenchmarkCaseResult,
  BenchmarkReport,
  BenchmarkStrategySummary,
  GoldenQuestion,
  InvestigationResult,
  RetrievalStrategy,
} from "./types";

export const BENCHMARK_STRATEGIES: RetrievalStrategy[] = ["fast", "thinking", "adaptive"];

/** Fixed so screenshots and tests do not change from run to run. */
export const BENCHMARK_GENERATED_AT = "2026-07-17T16:00:00.000Z";

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Fact accuracy is intentionally provenance-backed: a claim only scores when
 * every evidence item in its golden hop is present. This avoids rewarding an
 * answer that guesses the right wording without retrieving its support.
 */
export function scoreFactAccuracy(
  question: GoldenQuestion,
  result: InvestigationResult
): number {
  const ids = new Set(result.evidence.map((match) => match.record.id));
  const supportedFacts = question.hops.filter((hop) =>
    hop.evidenceIds.every((evidenceId) => ids.has(evidenceId))
  ).length;
  return question.hops.length === 0 ? 1 : supportedFacts / question.hops.length;
}

function toCaseResult(
  question: GoldenQuestion,
  strategy: RetrievalStrategy,
  result: InvestigationResult
): BenchmarkCaseResult {
  const accuracy = round(scoreFactAccuracy(question, result));
  return {
    strategy,
    answer: result.answer,
    expectedAnswer: question.expectedAnswer,
    accuracy,
    correct: accuracy === 1,
    evidenceRecall: result.metrics.evidenceRecall ?? 0,
    sourceCoverage: result.metrics.sourceCoverage ?? 0,
    latencyMs: result.metrics.latencyMs,
    calls: result.metrics.calls,
    fastCalls: result.metrics.fastCalls,
    thinkingCalls: result.metrics.thinkingCalls,
    estimatedCost: result.metrics.estimatedCost,
    escalated: strategy === "adaptive" && result.metrics.thinkingCalls > 0,
    evidenceIds: result.evidence.map((match) => match.record.id),
  };
}

function runCase(question: GoldenQuestion): BenchmarkCase {
  const entries = BENCHMARK_STRATEGIES.map((strategy) => {
    const result = investigate(question.question, strategy);
    return [strategy, toCaseResult(question, strategy, result)] as const;
  });

  return {
    questionId: question.id,
    question: question.question,
    difficulty: question.difficulty,
    expectedAnswer: question.expectedAnswer,
    requiredEvidenceIds: [...question.requiredEvidenceIds],
    results: Object.fromEntries(entries) as Record<RetrievalStrategy, BenchmarkCaseResult>,
  };
}

export function summarizeBenchmark(cases: BenchmarkCase[]): BenchmarkStrategySummary[] {
  return BENCHMARK_STRATEGIES.map((strategy) => {
    const results = cases.map((benchmarkCase) => benchmarkCase.results[strategy]);
    const correct = results.filter((result) => result.correct).length;
    return {
      strategy,
      accuracy: round(mean(results.map((result) => result.accuracy))),
      evidenceRecall: round(mean(results.map((result) => result.evidenceRecall))),
      sourceCoverage: round(mean(results.map((result) => result.sourceCoverage))),
      latencyMs: round(mean(results.map((result) => result.latencyMs)), 1),
      calls: round(mean(results.map((result) => result.calls)), 2),
      fastCalls: round(mean(results.map((result) => result.fastCalls)), 2),
      thinkingCalls: round(mean(results.map((result) => result.thinkingCalls)), 2),
      estimatedCost: round(mean(results.map((result) => result.estimatedCost)), 4),
      correct,
      total: results.length,
      escalationRate:
        strategy === "adaptive"
          ? round(mean(results.map((result) => (result.escalated ? 1 : 0))))
          : 0,
    };
  });
}

export function runBenchmark(): BenchmarkReport {
  const cases = GOLDEN_QUESTIONS.map(runCase);
  return {
    generatedAt: BENCHMARK_GENERATED_AT,
    corpus: {
      records: FIXTURE_RECORDS.length,
      questions: GOLDEN_QUESTIONS.length,
      sources: ["slack", "github", "linear", "posthog", "document"],
    },
    strategies: summarizeBenchmark(cases),
    cases,
    recommendedStrategy: "adaptive",
    notes: [
      "Latency is deterministic simulated retrieval time; it is not browser wall-clock time.",
      "Estimated cost is a relative demo estimate based on fast and thinking call counts.",
      "Accuracy requires provenance-backed fact support; evidence recall measures the golden evidence IDs retrieved.",
      "Adaptive always tries fast recall first and escalates only when evidence sufficiency gates fail.",
    ],
  };
}

export const DEFAULT_BENCHMARK = runBenchmark();
