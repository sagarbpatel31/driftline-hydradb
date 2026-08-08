import { describe, expect, it, vi } from "vitest";

import { DEFAULT_QUESTION } from "../src/lib/fixtures";
import type { HydraReadiness } from "../src/lib/hydra-readiness";
import { investigate } from "../src/lib/retrieval";
import type { EvidenceSource } from "../src/lib/types";
import { runHydraCheck } from "../scripts/hydra-check";

const SOURCES: EvidenceSource[] = ["slack", "github", "linear", "posthog", "document"];

function ready(overrides: Partial<HydraReadiness> = {}): HydraReadiness {
  const sources = Object.fromEntries(
    SOURCES.map((source) => [
      source,
      {
        source,
        state: "ready" as const,
        ingestionPath: source === "document" ? ("document" as const) : ("native" as const),
        native: source !== "document",
        catalogAvailable: true,
        connectorCount: source === "document" ? 0 : 1,
        resourceCount: source === "document" ? 0 : 1,
        indexedCanonicalEvidence: 1,
        searchableCanonicalEvidence: 1,
        expectedCanonicalEvidence: 1,
      },
    ])
  ) as HydraReadiness["sources"];
  return {
    configured: true,
    authenticated: true,
    liveEnabled: true,
    benchmarkEnabled: true,
    database: "demo",
    collection: "connector-evidence",
    nativeReadyConnectorCount: 4,
    indexedCanonicalEvidenceCount: 18,
    searchableCanonicalEvidenceCount: 18,
    expectedCanonicalEvidenceCount: 18,
    processedDocumentCount: 4,
    expectedDocumentCount: 4,
    smokeQueryCount: 5,
    provenanceIssues: [],
    sources,
    demoReady: true,
    blockingReasons: [],
    checkedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("hydra:check acceptance gate", () => {
  it("requires readiness and full default-question support", async () => {
    const result = await runHydraCheck({
      readReadiness: async () => ready(),
      investigate: async () => investigate(DEFAULT_QUESTION, "adaptive"),
    });

    expect(result).toMatchObject({
      demoReady: true,
      searchableCanonicalRecords: 18,
      expectedCanonicalRecords: 18,
      smokeQueries: 5,
      defaultQuestion: {
        factSupport: 1,
        evidenceRecall: 1,
        sourceCoverage: 1,
      },
    });
  });

  it("fails before asking the default question when readiness is blocked", async () => {
    const runInvestigation = vi.fn();
    await expect(
      runHydraCheck({
        readReadiness: async () =>
          ready({ demoReady: false, blockingReasons: ["Documents are still indexing."] }),
        investigate: runInvestigation,
      })
    ).rejects.toThrow("HydraDB demo is not ready. Documents are still indexing.");
    expect(runInvestigation).not.toHaveBeenCalled();
  });

  it("fails when the default answer is not fully provenance-backed", async () => {
    const incomplete = investigate(DEFAULT_QUESTION, "adaptive");
    incomplete.evidence = incomplete.evidence.filter(
      (match) => match.record.source !== "posthog"
    );
    await expect(
      runHydraCheck({
        readReadiness: async () => ready(),
        investigate: async () => incomplete,
      })
    ).rejects.toThrow("default-question acceptance failed");
  });
});
