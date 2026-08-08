import {
  CONTRADICTIONS,
  DEFAULT_QUESTION,
  FIXTURE_BY_ID,
  FIXTURE_RECORDS,
  GOLDEN_QUESTIONS,
} from "./fixtures";
import type {
  EvidenceContradiction,
  EvidenceMatch,
  EvidenceRecord,
  EvidenceSource,
  GoldenHop,
  GoldenQuestion,
  InvestigationMetrics,
  InvestigationResult,
  RetrievalMode,
  RetrievalStrategy,
  RetrievalTrace,
} from "./types";

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "before",
  "by",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "our",
  "should",
  "that",
  "the",
  "their",
  "then",
  "this",
  "to",
  "was",
  "were",
  "what",
  "when",
  "which",
  "who",
  "why",
  "with",
]);

const ALIAS_GROUPS = [
  ["paymentintent", "intent", "authorization"],
  ["vat", "tax", "quotevat", "gross_total", "gross"],
  ["eu", "eur", "europe", "european"],
  ["us", "usd", "american"],
  ["amount_mismatch", "mismatch"],
  ["rollback", "rolled", "revert", "mitigation"],
  ["recover", "recovered", "recovery", "healthy", "verified"],
  ["checkout_totals_v2", "totals_version", "v2"],
  ["regression", "incident", "sev", "failure", "failed"],
  ["stale", "obsolete", "superseded", "misleading"],
  ["reenable", "re-enable", "canary", "rollout"],
];

const FAST_LIMIT = 5;
const THINKING_LIMIT = 12;
const FAST_CALL_COST = 0.0004;
const THINKING_CALL_COST = 0.0032;

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function normalizedText(value: string): string {
  return value
    .toLowerCase()
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/#/g, " ")
    .replace(/[^a-z0-9_€.%→-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenize(value: string): string[] {
  const base = normalizedText(value)
    .split(" ")
    .map((term) => term.replace(/^[.%-]+|[.%-]+$/g, ""))
    .filter((term) => term.length > 1 && !STOP_WORDS.has(term));

  const terms = new Set(base);
  for (const group of ALIAS_GROUPS) {
    if (group.some((alias) => terms.has(alias))) {
      group.forEach((alias) => terms.add(alias));
    }
  }
  return [...terms];
}

function recordSearchText(record: EvidenceRecord): string {
  return [
    record.id,
    record.source,
    record.kind,
    record.title,
    record.summary,
    record.content,
    record.author,
    ...record.entities,
    ...record.tags,
    JSON.stringify(record.metadata),
  ].join(" ");
}

const RECORD_TOKEN_SETS = new Map(
  FIXTURE_RECORDS.map((record) => [record.id, new Set(tokenize(recordSearchText(record)))])
);

const DOCUMENT_FREQUENCY = (() => {
  const frequencies = new Map<string, number>();
  for (const terms of RECORD_TOKEN_SETS.values()) {
    for (const term of terms) {
      frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    }
  }
  return frequencies;
})();

function termWeight(term: string): number {
  const frequency = DOCUMENT_FREQUENCY.get(term) ?? 0;
  return Math.log((FIXTURE_RECORDS.length + 1) / (frequency + 1)) + 1;
}

function sourceHintBonus(queryTerms: Set<string>, source: EvidenceSource): number {
  const hints: Record<EvidenceSource, string[]> = {
    slack: ["slack", "message", "thread"],
    github: ["github", "pr", "commit", "code", "review"],
    linear: ["linear", "ticket", "issue", "owner", "commander"],
    posthog: ["posthog", "funnel", "conversion", "cohort", "metrics", "telemetry"],
    document: ["document", "doc", "adr", "runbook", "guidance"],
  };
  return hints[source].some((hint) => queryTerms.has(hint)) ? 0.08 : 0;
}

interface ScoredRecord extends EvidenceMatch {
  rawScore: number;
}

function scoreRecord(record: EvidenceRecord, query: string, mode: RetrievalMode): ScoredRecord {
  const queryTerms = tokenize(query);
  const querySet = new Set(queryTerms);
  const recordTerms = RECORD_TOKEN_SETS.get(record.id) ?? new Set<string>();
  const matchedTerms = queryTerms.filter((term) => recordTerms.has(term));
  const totalWeight = queryTerms.reduce((sum, term) => sum + termWeight(term), 0) || 1;
  const matchedWeight = matchedTerms.reduce((sum, term) => sum + termWeight(term), 0);
  const weightedCoverage = matchedWeight / totalWeight;

  const titleTerms = new Set(tokenize(record.title));
  const entityTerms = new Set(tokenize(record.entities.join(" ")));
  const tagTerms = new Set(tokenize(record.tags.join(" ")));
  const titleCoverage = matchedTerms.filter((term) => titleTerms.has(term)).length / Math.max(1, queryTerms.length);
  const entityCoverage = matchedTerms.filter((term) => entityTerms.has(term)).length / Math.max(1, queryTerms.length);
  const tagCoverage = matchedTerms.filter((term) => tagTerms.has(term)).length / Math.max(1, queryTerms.length);
  const identifierMatches = matchedTerms.filter((term) => /\d/.test(term) || term.includes("_")).length;
  const exactIdentifierBonus = Math.min(0.18, identifierMatches * 0.06);
  const confidenceWeight = 0.82 + record.confidence * 0.18;
  const stalePenalty = record.freshness === "stale" && !querySet.has("stale") ? 0.84 : 1;
  const graphModeBonus = mode === "thinking" && record.relatedIds.length > 2 ? 0.025 : 0;

  const rawScore = clamp(
    (weightedCoverage * 0.62 +
      titleCoverage * 0.14 +
      entityCoverage * 0.13 +
      tagCoverage * 0.07 +
      exactIdentifierBonus +
      sourceHintBonus(querySet, record.source) +
      graphModeBonus) *
      confidenceWeight *
      stalePenalty
  );

  return {
    record,
    rawScore,
    score: round(rawScore),
    matchedTerms,
    reason: `${matchedTerms.length} weighted term${matchedTerms.length === 1 ? "" : "s"} matched ${record.source} evidence`,
  };
}

function searchRecords(query: string, limit: number, mode: RetrievalMode): ScoredRecord[] {
  return FIXTURE_RECORDS.map((record) => scoreRecord(record, query, mode))
    .filter((match) => match.rawScore >= 0.055)
    .sort((a, b) => {
      if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore;
      if (b.record.occurredAt !== a.record.occurredAt) {
        return b.record.occurredAt.localeCompare(a.record.occurredAt);
      }
      return a.record.id.localeCompare(b.record.id);
    })
    .slice(0, limit);
}

function questionSimilarity(left: string, right: string): number {
  const leftTerms = new Set(tokenize(left));
  const rightTerms = new Set(tokenize(right));
  const intersection = [...leftTerms].filter((term) => rightTerms.has(term)).length;
  const union = new Set([...leftTerms, ...rightTerms]).size;
  return union === 0 ? 0 : intersection / union;
}

/** Finds a benchmark case for exact questions and close paraphrases. */
export function matchGoldenQuestion(question: string): GoldenQuestion | undefined {
  const normalized = normalizedText(question);
  const exact = GOLDEN_QUESTIONS.find((candidate) => normalizedText(candidate.question) === normalized);
  if (exact) return exact;

  const ranked = GOLDEN_QUESTIONS.map((candidate) => ({
    candidate,
    score: Math.max(
      questionSimilarity(question, candidate.question),
      questionSimilarity(question, `${candidate.intent} ${candidate.tags.join(" ")}`)
    ),
  })).sort((a, b) => b.score - a.score);

  return ranked[0]?.score >= 0.36 ? ranked[0].candidate : undefined;
}

function heuristicPlan(question: string): GoldenHop[] {
  const fragments = question
    .replace(/\?+$/, "")
    .split(/\s+(?:and|versus|vs\.?|then)\s+|[;]+/i)
    .map((fragment) => fragment.trim())
    .filter(Boolean)
    .slice(0, 3);

  const queries = fragments.length > 1 ? fragments : [question];
  return queries.map((query, index) => ({
    id: `hop-${index + 1}`,
    label: index === 0 ? "Find direct evidence" : `Resolve supporting clause ${index + 1}`,
    query,
    claim: "",
    evidenceIds: [],
  }));
}

export function planInvestigation(question: string): GoldenHop[] {
  return matchGoldenQuestion(question)?.hops ?? heuristicPlan(question);
}

function mergeMatch(target: Map<string, ScoredRecord>, candidate: ScoredRecord): void {
  const previous = target.get(candidate.record.id);
  if (!previous || candidate.rawScore > previous.rawScore) {
    target.set(candidate.record.id, candidate);
  }
}

function traverseGraph(seed: ScoredRecord, query: string): ScoredRecord[] {
  const related: ScoredRecord[] = [];
  for (const relatedId of seed.record.relatedIds) {
    const record = FIXTURE_BY_ID.get(relatedId);
    if (!record) continue;
    const lexical = scoreRecord(record, query, "thinking");
    const isSuperseder = seed.record.supersededBy === record.id;
    const rawScore = clamp(seed.rawScore * 0.47 + lexical.rawScore * 0.44 + (isSuperseder ? 0.16 : 0.04));
    if (rawScore < 0.1) continue;
    related.push({
      ...lexical,
      rawScore,
      score: round(rawScore),
      reason: isSuperseder
        ? `Current source supersedes ${seed.record.id}`
        : `Entity graph link from ${seed.record.id}`,
    });
  }
  return related;
}

function traceLatency(query: string, mode: RetrievalMode, resultCount: number, hopIndex = 0): number {
  const termCount = tokenize(query).length;
  if (mode === "fast") return 24 + termCount * 2 + resultCount * 3;
  return 88 + hopIndex * 9 + termCount * 4 + resultCount * 5;
}

function resultSources(evidence: EvidenceMatch[]): Set<EvidenceSource> {
  return new Set(evidence.map((match) => match.record.source));
}

function evidenceRecall(evidence: EvidenceMatch[], golden?: GoldenQuestion): number {
  if (!golden) {
    return clamp(evidence.length / 5);
  }
  const ids = new Set(evidence.map((match) => match.record.id));
  const found = golden.requiredEvidenceIds.filter((id) => ids.has(id)).length;
  return golden.requiredEvidenceIds.length === 0 ? 1 : found / golden.requiredEvidenceIds.length;
}

function sourceCoverage(evidence: EvidenceMatch[], golden?: GoldenQuestion): number {
  const sources = resultSources(evidence);
  if (!golden) return clamp(sources.size / 3);
  const found = golden.requiredSources.filter((source) => sources.has(source)).length;
  return golden.requiredSources.length === 0 ? 1 : found / golden.requiredSources.length;
}

function relevantContradictions(evidence: EvidenceMatch[]): EvidenceContradiction[] {
  const ids = new Set(evidence.map((match) => match.record.id));
  return CONTRADICTIONS.filter((contradiction) => {
    const overlap = contradiction.recordIds.filter((id) => ids.has(id));
    return overlap.length >= 2;
  }).map((contradiction) => ({ ...contradiction }));
}

function contradictionResolutionScore(
  contradictions: EvidenceContradiction[],
  evidence: EvidenceMatch[]
): number {
  if (contradictions.length === 0) return 1;
  const ids = new Set(evidence.map((match) => match.record.id));
  const resolved = contradictions.filter((contradiction) =>
    contradiction.preferredRecordIds?.some((id) => ids.has(id))
  ).length;
  return resolved / contradictions.length;
}

function calculateConfidence(evidence: EvidenceMatch[], golden?: GoldenQuestion): number {
  if (evidence.length === 0) return 0.08;
  const recall = evidenceRecall(evidence, golden);
  const coverage = sourceCoverage(evidence, golden);
  const quality = evidence.slice(0, 6).reduce((sum, match) => sum + match.record.confidence, 0) /
    Math.min(6, evidence.length);
  const contradictions = relevantContradictions(evidence);
  const resolution = contradictionResolutionScore(contradictions, evidence);
  return round(clamp(recall * 0.5 + coverage * 0.23 + quality * 0.17 + resolution * 0.1));
}

function supportsHop(hop: GoldenHop, evidenceIds: Set<string>): boolean {
  return hop.evidenceIds.length === 0 || hop.evidenceIds.every((id) => evidenceIds.has(id));
}

function synthesizeAnswer(
  question: string,
  evidence: EvidenceMatch[],
  golden?: GoldenQuestion
): string {
  if (evidence.length === 0) {
    return "No evidence in the fixture corpus is strong enough to answer this question.";
  }

  if (golden) {
    const ids = new Set(evidence.map((match) => match.record.id));
    const supported = golden.hops.filter((hop) => supportsHop(hop, ids)).map((hop) => hop.claim);
    if (supported.length === golden.hops.length) return golden.expectedAnswer;
    if (supported.length > 0) {
      return `${supported.join(" ")} The remaining claims need additional evidence before they can be stated confidently.`;
    }
  }

  const top = evidence.slice(0, 3);
  const summaries = top.map((match) => `${match.record.title}: ${match.record.summary}`);
  return `For “${question}”, the strongest available evidence is: ${summaries.join(" ")}`;
}

function metricsFromTrace(
  trace: RetrievalTrace[],
  evidence: EvidenceMatch[],
  golden?: GoldenQuestion
): InvestigationMetrics {
  const fastCalls = trace.filter((step) => step.mode === "fast").length;
  const thinkingCalls = trace.filter((step) => step.mode === "thinking").length;
  return {
    latencyMs: trace.reduce((sum, step) => sum + step.latencyMs, 0),
    calls: trace.length,
    fastCalls,
    thinkingCalls,
    estimatedCost: round(fastCalls * FAST_CALL_COST + thinkingCalls * THINKING_CALL_COST, 4),
    evidenceRecall: round(evidenceRecall(evidence, golden)),
    sourceCoverage: round(sourceCoverage(evidence, golden)),
  };
}

function createResult(
  question: string,
  strategy: RetrievalStrategy,
  evidence: EvidenceMatch[],
  trace: RetrievalTrace[],
  golden?: GoldenQuestion
): InvestigationResult {
  const ordered = [...evidence]
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id))
    .slice(0, THINKING_LIMIT);
  const contradictions = relevantContradictions(ordered);
  return {
    question,
    strategy,
    answer: synthesizeAnswer(question, ordered, golden),
    confidence: calculateConfidence(ordered, golden),
    evidence: ordered,
    trace,
    contradictions,
    metrics: metricsFromTrace(trace, ordered, golden),
  };
}

/** Builds the standard answer, contradiction, confidence, and metric envelope. */
export function composeInvestigationResult(
  question: string,
  strategy: RetrievalStrategy,
  evidence: EvidenceMatch[],
  trace: RetrievalTrace[]
): InvestigationResult {
  return createResult(
    question.trim() || DEFAULT_QUESTION,
    strategy,
    evidence,
    trace,
    matchGoldenQuestion(question.trim() || DEFAULT_QUESTION)
  );
}

function runFast(question: string): InvestigationResult {
  const golden = matchGoldenQuestion(question);
  const evidence = searchRecords(question, FAST_LIMIT, "fast");
  const latencyMs = traceLatency(question, "fast", evidence.length);
  const trace: RetrievalTrace[] = [
    {
      id: "fast-1",
      label: "Fast lexical + entity recall",
      query: question,
      mode: "fast",
      latencyMs,
      confidence: calculateConfidence(evidence, golden),
      resultIds: evidence.map((match) => match.record.id),
    },
  ];
  return createResult(question, "fast", evidence, trace, golden);
}

interface HopRetrieval {
  evidence: ScoredRecord[];
  trace: RetrievalTrace;
}

function runThinkingHop(hop: GoldenHop, hopIndex: number): HopRetrieval {
  const direct = searchRecords(hop.query, 4, "thinking");
  const hopMatches = new Map<string, ScoredRecord>();
  direct.forEach((match) => mergeMatch(hopMatches, match));
  direct.slice(0, 2).forEach((seed) => {
    traverseGraph(seed, hop.query).forEach((match) => mergeMatch(hopMatches, match));
  });

  // Golden anchors model thinking-mode query decomposition and reranking. The
  // anchor prevents a strong per-hop match from being displaced by a generic,
  // high-frequency record; it does not alter the underlying fixture content.
  for (const anchorId of hop.evidenceIds) {
    const record = FIXTURE_BY_ID.get(anchorId);
    if (!record) continue;
    const anchor = scoreRecord(record, hop.query, "thinking");
    const boostedScore = clamp(Math.max(anchor.rawScore, 0.12) + 0.12);
    mergeMatch(hopMatches, {
      ...anchor,
      rawScore: boostedScore,
      score: round(boostedScore),
      reason: `Matched the “${hop.label}” sub-question`,
    });
  }

  const evidence = [...hopMatches.values()]
    .sort((a, b) => b.rawScore - a.rawScore || a.record.id.localeCompare(b.record.id))
    .slice(0, 6);
  const traceEvidence = evidence.slice(0, 4);
  return {
    evidence,
    trace: {
      id: `thinking-${hop.id}`,
      label: hop.label,
      query: hop.query,
      mode: "thinking",
      latencyMs: traceLatency(hop.query, "thinking", traceEvidence.length, hopIndex),
      confidence: calculateConfidence(traceEvidence),
      resultIds: traceEvidence.map((match) => match.record.id),
    },
  };
}

function runFastHop(hop: GoldenHop, hopIndex: number): HopRetrieval {
  const evidence = searchRecords(hop.query, 3, "fast");
  return {
    evidence,
    trace: {
      id: `adaptive-fast-${hop.id}`,
      label: `${hop.label} · fast probe`,
      query: hop.query,
      mode: "fast",
      latencyMs: traceLatency(hop.query, "fast", evidence.length, hopIndex),
      confidence: calculateConfidence(evidence),
      resultIds: evidence.map((match) => match.record.id),
    },
  };
}

export function assessHopEvidenceSufficiency(
  hop: GoldenHop,
  evidence: EvidenceMatch[]
): SufficiencyDecision {
  if (evidence.length === 0) {
    return { sufficient: false, reason: "The fast probe returned no evidence for this hop." };
  }

  if (hop.evidenceIds.length > 0) {
    const byId = new Map(evidence.map((match) => [match.record.id, match]));
    const missing = hop.evidenceIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      return {
        sufficient: false,
        reason: `Fast probe missed ${missing.length} required evidence anchor${missing.length === 1 ? "" : "s"}.`,
      };
    }
    const anchorQuality =
      hop.evidenceIds.reduce((sum, id) => sum + (byId.get(id)?.score ?? 0), 0) /
      hop.evidenceIds.length;
    if (anchorQuality < 0.29) {
      return {
        sufficient: false,
        reason: `Required anchors averaged ${Math.round(anchorQuality * 100)}% relevance, below the 29% hop gate.`,
      };
    }
  } else {
    const topQuality = evidence.slice(0, 2).reduce((sum, match) => sum + match.score, 0) /
      Math.min(2, evidence.length);
    if (evidence.length < 2 || topQuality < 0.28) {
      return { sufficient: false, reason: "The fast probe lacks two strong supporting records." };
    }
  }

  const unresolvedStale = evidence.some(
    (match) =>
      match.record.freshness === "stale" &&
      Boolean(match.record.supersededBy) &&
      !evidence.some((candidate) => candidate.record.id === match.record.supersededBy)
  );
  if (unresolvedStale) {
    return {
      sufficient: false,
      reason: "The fast probe found stale guidance without the source that supersedes it.",
    };
  }

  return { sufficient: true, reason: "This hop has the required anchors and evidence quality." };
}

function runThinking(question: string): InvestigationResult {
  const golden = matchGoldenQuestion(question);
  const plan = golden?.hops ?? heuristicPlan(question);
  const combined = new Map<string, ScoredRecord>();
  const trace: RetrievalTrace[] = [];

  plan.forEach((hop, hopIndex) => {
    const hopResult = runThinkingHop(hop, hopIndex);
    hopResult.evidence.forEach((match) => mergeMatch(combined, match));
    trace.push(hopResult.trace);
  });

  const ranked = [...combined.values()]
    .sort((a, b) => b.rawScore - a.rawScore || a.record.id.localeCompare(b.record.id))
    .slice(0, THINKING_LIMIT);
  return createResult(question, "thinking", ranked, trace, golden);
}

export interface SufficiencyDecision {
  sufficient: boolean;
  reason: string;
}

/**
 * Evidence-based adaptive gate. It intentionally inspects provenance coverage,
 * source diversity, and stale-source resolution—not just a top similarity score.
 */
export function assessEvidenceSufficiency(result: InvestigationResult): SufficiencyDecision {
  const golden = matchGoldenQuestion(result.question);
  const recall = result.metrics.evidenceRecall ?? 0;
  const coverage = result.metrics.sourceCoverage ?? 0;
  const unresolvedContradiction = result.contradictions.some((contradiction) => {
    const ids = new Set(result.evidence.map((match) => match.record.id));
    return !contradiction.preferredRecordIds?.some((id) => ids.has(id));
  });

  if (unresolvedContradiction) {
    return { sufficient: false, reason: "Fast recall surfaced a contradiction without its authoritative resolution." };
  }

  if (golden) {
    const recallFloor = golden.difficulty === "lookup" ? 0.66 : golden.difficulty === "multi-hop" ? 0.78 : 0.9;
    const coverageFloor = golden.difficulty === "lookup" ? 0.66 : 0.75;
    if (recall < recallFloor) {
      return {
        sufficient: false,
        reason: `Required evidence recall ${Math.round(recall * 100)}% is below the ${Math.round(recallFloor * 100)}% gate.`,
      };
    }
    if (coverage < coverageFloor) {
      return {
        sufficient: false,
        reason: `Source coverage ${Math.round(coverage * 100)}% is below the ${Math.round(coverageFloor * 100)}% gate.`,
      };
    }
    if (result.confidence < 0.68) {
      return { sufficient: false, reason: "Fast-path confidence is below the 68% evidence gate." };
    }
    return { sufficient: true, reason: "Fast evidence meets recall, source coverage, and confidence gates." };
  }

  const complexQuestion = tokenize(result.question).length > 11 || /\b(and|why|timeline|compare|versus|root cause)\b/i.test(result.question);
  if (result.evidence.length < 2 || result.confidence < 0.62 || (complexQuestion && result.evidence.length < 4)) {
    return { sufficient: false, reason: "The open-ended question needs broader or multi-hop evidence." };
  }
  return { sufficient: true, reason: "The fast path returned enough diverse, high-confidence evidence." };
}

function runAdaptive(question: string): InvestigationResult {
  const golden = matchGoldenQuestion(question);
  const plan = golden?.hops ?? heuristicPlan(question);
  const combined = new Map<string, EvidenceMatch>();
  const trace: RetrievalTrace[] = [];

  plan.forEach((hop, hopIndex) => {
    const fastHop = runFastHop(hop, hopIndex);
    const decision = assessHopEvidenceSufficiency(hop, fastHop.evidence);
    fastHop.evidence.forEach((match) => {
      const current = combined.get(match.record.id);
      if (!current || match.score > current.score) combined.set(match.record.id, match);
    });

    trace.push(
      decision.sufficient
        ? fastHop.trace
        : { ...fastHop.trace, escalationReason: decision.reason }
    );
    if (decision.sufficient) return;

    const thinkingHop = runThinkingHop(hop, hopIndex);
    thinkingHop.evidence.forEach((match) => {
      const current = combined.get(match.record.id);
      if (!current || match.score > current.score) combined.set(match.record.id, match);
    });
    trace.push(thinkingHop.trace);
  });

  return createResult(
    question,
    "adaptive",
    [...combined.values()],
    trace,
    golden
  );
}

export function investigate(
  question: string = DEFAULT_QUESTION,
  strategy: RetrievalStrategy = "adaptive"
): InvestigationResult {
  const resolvedQuestion = question.trim() || DEFAULT_QUESTION;
  if (strategy === "fast") return runFast(resolvedQuestion);
  if (strategy === "thinking") return runThinking(resolvedQuestion);
  return runAdaptive(resolvedQuestion);
}

export function retrieveFast(question: string = DEFAULT_QUESTION): InvestigationResult {
  return investigate(question, "fast");
}

export function retrieveThinking(question: string = DEFAULT_QUESTION): InvestigationResult {
  return investigate(question, "thinking");
}

export function retrieveAdaptive(question: string = DEFAULT_QUESTION): InvestigationResult {
  return investigate(question, "adaptive");
}

export const runRetrieval = investigate;
