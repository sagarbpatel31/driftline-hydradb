import { describe, expect, it } from "vitest";

import {
  CONTRADICTIONS,
  DEFAULT_QUESTION,
  FIXTURE_RECORDS,
  GOLDEN_QUESTIONS,
} from "../src/lib/fixtures";
import {
  assessEvidenceSufficiency,
  investigate,
  retrieveAdaptive,
  retrieveThinking,
} from "../src/lib/retrieval";
import { investigateWithHydra, mapHydraEvidence } from "../src/lib/hydradb";
import type { HydraDBClient } from "../src/lib/hydradb";

describe("Driftline fixture corpus", () => {
  it("contains cross-tool, temporal, and stale evidence", () => {
    expect(FIXTURE_RECORDS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(FIXTURE_RECORDS.map((record) => record.source))).toEqual(
      new Set(["slack", "github", "linear", "posthog", "document"])
    );
    expect(FIXTURE_RECORDS.some((record) => record.freshness === "stale")).toBe(true);
    expect(FIXTURE_RECORDS.some((record) => record.supersededBy)).toBe(true);
    expect(CONTRADICTIONS.some((item) => item.severity === "high")).toBe(true);
  });

  it("defines six multi-source golden investigations", () => {
    expect(GOLDEN_QUESTIONS).toHaveLength(6);
    expect(
      GOLDEN_QUESTIONS.every(
        (question) =>
          question.hops.length >= 2 &&
          question.requiredEvidenceIds.length >= 3 &&
          question.expectedFacts.length === question.hops.length
      )
    ).toBe(true);
  });
});

describe("deterministic retrieval", () => {
  it("returns byte-for-byte stable mock investigations", () => {
    expect(investigate(DEFAULT_QUESTION, "adaptive")).toEqual(
      investigate(DEFAULT_QUESTION, "adaptive")
    );
  });

  it("thinking mode follows a per-hop evidence chain", () => {
    const question = GOLDEN_QUESTIONS.find((item) => item.id === "q-root-cause")!;
    const result = retrieveThinking(question.question);
    const evidenceIds = new Set(result.evidence.map((match) => match.record.id));

    expect(result.trace).toHaveLength(question.hops.length);
    expect(result.trace.every((step) => step.mode === "thinking")).toBe(true);
    expect(question.requiredEvidenceIds.every((id) => evidenceIds.has(id))).toBe(true);
    expect(result.answer).toBe(question.expectedAnswer);
    expect(result.metrics.evidenceRecall).toBe(1);
  });

  it("adaptive routing escalates only weak hops", () => {
    const complex = GOLDEN_QUESTIONS.find((item) => item.id === "q-root-cause")!;
    const lookup = GOLDEN_QUESTIONS.find((item) => item.id === "q-mitigation")!;
    const complexResult = retrieveAdaptive(complex.question);
    const lookupResult = retrieveAdaptive(lookup.question);

    expect(complexResult.metrics.fastCalls).toBe(complex.hops.length);
    expect(complexResult.metrics.thinkingCalls).toBeGreaterThan(0);
    expect(complexResult.metrics.thinkingCalls).toBeLessThan(complex.hops.length);
    expect(
      complexResult.trace.some(
        (step) => step.mode === "fast" && Boolean(step.escalationReason)
      )
    ).toBe(true);

    expect(lookupResult.metrics.fastCalls).toBe(lookup.hops.length);
    expect(lookupResult.metrics.thinkingCalls).toBe(0);
    expect(lookupResult.answer).toBe(lookup.expectedAnswer);
  });

  it("surfaces and resolves the stale-document contradiction", () => {
    const question = GOLDEN_QUESTIONS.find((item) => item.id === "q-stale-document")!;
    const result = retrieveAdaptive(question.question);
    const contradiction = result.contradictions.find(
      (item) => item.id === "contradiction-payment-sequence"
    );

    expect(contradiction?.severity).toBe("high");
    expect(contradiction?.preferredRecordIds).toContain("document-adr-027");
    expect(result.answer).toContain("ADR-027");
    expect(result.answer).toContain("stale");
  });

  it("marks broad whole-question fast recall as insufficient", () => {
    const fast = investigate(DEFAULT_QUESTION, "fast");
    const decision = assessEvidenceSufficiency(fast);

    expect(decision.sufficient).toBe(false);
    expect(decision.reason).toMatch(/evidence|coverage|confidence/i);
  });

  it("accepts an injected live client without ambient HydraDB credentials", async () => {
    const client: HydraDBClient = {
      async fullRecall() {
        return {
          chunks: [
            {
              source_id: "provider-github-pr-1842",
              source_type: "github",
              chunk_content: "fixture_id=github-pr-1842",
              relevancy_score: 0.93,
              additional_metadata: {
                app_provider: "github",
                source_record_id: "provider-github-pr-1842",
              },
            },
            {
              source_id: "provider-posthog-eu-errors-0926",
              source_type: "posthog",
              chunk_content: "fixture_id=posthog-eu-errors-0926",
              relevancy_score: 0.88,
              additional_metadata: {
                app_provider: "posthog",
                source_record_id: "provider-posthog-eu-errors-0926",
              },
            },
          ],
        };
      },
      async getProviderCatalog() {
        return [];
      },
      async listConnectors() {
        return [];
      },
      async getConnector() {
        return {};
      },
      async listConnectorResources() {
        return [];
      },
      async listContext() {
        return { sources: [], total: 0 };
      },
      async ingestAppKnowledge() {
        return { results: [] };
      },
      async ingestFile() {
        return { results: [] };
      },
      async ingestFixtureCorpus() {
        return { results: [], batches: 0 };
      },
      async getContextStatus() {
        return { statuses: [] };
      },
    };

    const result = await investigateWithHydra(DEFAULT_QUESTION, "fast", client);
    expect(result.strategy).toBe("fast");
    expect(result.evidence.map((item) => item.record.id)).toEqual([
      "github-pr-1842",
      "posthog-eu-errors-0926",
    ]);
  });

  it("normalizes non-fixture connector chunks instead of dropping them", () => {
    const evidence = mapHydraEvidence({
      chunks: [
        {
          source_id: "native-slack-C042-1712",
          chunk_content: "Checkout retries are failing only for the EU cohort.",
          relevancy_score: 0.87,
          additional_metadata: {
            app_provider: "Slack",
            title: "Message in #checkout-ops",
            author: "Avery Kim",
            timestamp: "2026-07-18T08:12:00Z",
            url: "https://slack.example.test/archives/C042/p1712",
            tags: ["checkout", "eu"],
          },
        },
      ],
    });

    expect(evidence).toHaveLength(1);
    expect(evidence[0].score).toBe(0.87);
    expect(evidence[0].record).toEqual(
      expect.objectContaining({
        id: "native-slack-C042-1712",
        source: "slack",
        title: "Message in #checkout-ops",
        author: "Avery Kim",
        occurredAt: "2026-07-18T08:12:00.000Z",
      })
    );
  });
});
