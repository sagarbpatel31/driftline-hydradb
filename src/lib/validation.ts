import type { BenchmarkReport, InvestigationResult, RetrievalStrategy } from "@/lib/types";

type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStrategy(value: unknown): value is RetrievalStrategy {
  return value === "fast" || value === "thinking" || value === "adaptive";
}

function isEvidenceRecord(value: unknown) {
  if (!isJsonObject(value)) return false;
  return (
    [
      "id",
      "source",
      "kind",
      "title",
      "summary",
      "content",
      "author",
      "occurredAt",
      "indexedAt",
      "url",
      "freshness",
    ].every((key) => typeof value[key] === "string") &&
    isStringArray(value.entities) &&
    isStringArray(value.tags) &&
    isStringArray(value.relatedIds) &&
    isFiniteNumber(value.confidence) &&
    isJsonObject(value.metadata)
  );
}

function isEvidenceMatch(value: unknown) {
  return (
    isJsonObject(value) &&
    isEvidenceRecord(value.record) &&
    isFiniteNumber(value.score) &&
    isStringArray(value.matchedTerms) &&
    (value.reason === undefined || typeof value.reason === "string")
  );
}

function isTrace(value: unknown) {
  return (
    isJsonObject(value) &&
    typeof value.query === "string" &&
    (value.mode === "fast" || value.mode === "thinking") &&
    isFiniteNumber(value.latencyMs) &&
    isFiniteNumber(value.confidence) &&
    isStringArray(value.resultIds) &&
    (value.label === undefined || typeof value.label === "string") &&
    (value.escalationReason === undefined || typeof value.escalationReason === "string")
  );
}

function isContradiction(value: unknown) {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.summary === "string" &&
    isStringArray(value.recordIds) &&
    (value.severity === undefined || ["low", "medium", "high"].includes(String(value.severity)))
  );
}

function isMetrics(value: unknown) {
  if (!isJsonObject(value)) return false;
  return (
    ["latencyMs", "calls", "fastCalls", "thinkingCalls", "estimatedCost"].every((key) =>
      isFiniteNumber(value[key]),
    ) &&
    (value.evidenceRecall === undefined || isFiniteNumber(value.evidenceRecall)) &&
    (value.sourceCoverage === undefined || isFiniteNumber(value.sourceCoverage)) &&
    (value.retrievalLatencyMs === undefined || isFiniteNumber(value.retrievalLatencyMs)) &&
    (value.wallClockMs === undefined || isFiniteNumber(value.wallClockMs))
  );
}

export function isInvestigationResult(value: unknown): value is InvestigationResult {
  return (
    isJsonObject(value) &&
    typeof value.question === "string" &&
    isStrategy(value.strategy) &&
    typeof value.answer === "string" &&
    isFiniteNumber(value.confidence) &&
    Array.isArray(value.evidence) &&
    value.evidence.every(isEvidenceMatch) &&
    Array.isArray(value.trace) &&
    value.trace.every(isTrace) &&
    Array.isArray(value.contradictions) &&
    value.contradictions.every(isContradiction) &&
    isMetrics(value.metrics)
  );
}

function isBenchmarkCaseResult(value: unknown) {
  if (!isJsonObject(value)) return false;
  return (
    isStrategy(value.strategy) &&
    typeof value.answer === "string" &&
    typeof value.expectedAnswer === "string" &&
    typeof value.correct === "boolean" &&
    typeof value.escalated === "boolean" &&
    [
      "accuracy",
      "evidenceRecall",
      "sourceCoverage",
      "latencyMs",
      "calls",
      "fastCalls",
      "thinkingCalls",
      "estimatedCost",
    ].every((key) => isFiniteNumber(value[key])) &&
    isStringArray(value.evidenceIds)
  );
}

function isBenchmarkCase(value: unknown) {
  if (!isJsonObject(value) || !isJsonObject(value.results)) return false;
  const results = value.results;
  return (
    typeof value.questionId === "string" &&
    typeof value.question === "string" &&
    typeof value.expectedAnswer === "string" &&
    ["lookup", "multi-hop", "adversarial"].includes(String(value.difficulty)) &&
    isStringArray(value.requiredEvidenceIds) &&
    ["fast", "thinking", "adaptive"].every((key) =>
      isBenchmarkCaseResult(results[key]),
    )
  );
}

function isBenchmarkSummary(value: unknown) {
  if (!isJsonObject(value)) return false;
  return (
    isStrategy(value.strategy) &&
    [
      "accuracy",
      "evidenceRecall",
      "sourceCoverage",
      "latencyMs",
      "calls",
      "fastCalls",
      "thinkingCalls",
      "estimatedCost",
      "correct",
      "total",
      "escalationRate",
    ].every((key) => isFiniteNumber(value[key]))
  );
}

export function isBenchmarkReport(value: unknown): value is BenchmarkReport {
  if (!isJsonObject(value) || !isJsonObject(value.corpus)) return false;
  return (
    typeof value.generatedAt === "string" &&
    isFiniteNumber(value.corpus.records) &&
    isFiniteNumber(value.corpus.questions) &&
    isStringArray(value.corpus.sources) &&
    Array.isArray(value.strategies) &&
    value.strategies.length > 0 &&
    value.strategies.every(isBenchmarkSummary) &&
    Array.isArray(value.cases) &&
    value.cases.every(isBenchmarkCase) &&
    isStrategy(value.recommendedStrategy) &&
    isStringArray(value.notes)
  );
}
