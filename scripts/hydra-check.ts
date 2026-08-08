import { pathToFileURL } from "node:url";

import { scoreFactAccuracy } from "../src/lib/benchmark";
import { DEFAULT_QUESTION, GOLDEN_QUESTIONS } from "../src/lib/fixtures";
import { getHydraReadiness, type HydraReadiness } from "../src/lib/hydra-readiness";
import {
  createHydraDBClient,
  investigateWithHydra,
  isHydraConfigured,
  type HydraDBClient,
} from "../src/lib/hydradb";
import type { InvestigationResult } from "../src/lib/types";
import { loadLocalEnvironment, redactSecrets } from "./env";

export interface HydraCheckResult {
  configured: true;
  authenticated: true;
  demoReady: true;
  nativeReadyConnectorCount: number;
  indexedCanonicalRecords: number;
  searchableCanonicalRecords: number;
  expectedCanonicalRecords: number;
  processedDocuments: number;
  expectedDocuments: number;
  smokeQueries: number;
  defaultQuestion: {
    factSupport: number;
    evidenceRecall: number;
    sourceCoverage: number;
    evidenceFound: number;
    evidenceExpected: number;
  };
}

export interface RunHydraCheckOptions {
  client?: HydraDBClient;
  environment?: Record<string, string | undefined>;
  readReadiness?: () => Promise<HydraReadiness>;
  investigate?: () => Promise<InvestigationResult>;
}

export async function runHydraCheck(options: RunHydraCheckOptions = {}): Promise<HydraCheckResult> {
  const client = options.client ?? createHydraDBClient();
  const readiness = options.readReadiness
    ? await options.readReadiness()
    : await getHydraReadiness({
        client,
        environment: options.environment ?? process.env,
        force: true,
      });
  if (!readiness.demoReady) {
    const reasons = readiness.blockingReasons.length
      ? readiness.blockingReasons.join(" ")
      : "The readiness gate did not pass.";
    throw new Error(`HydraDB demo is not ready. ${reasons}`);
  }

  const result = options.investigate
    ? await options.investigate()
    : await investigateWithHydra(DEFAULT_QUESTION, "adaptive", client);
  const golden = GOLDEN_QUESTIONS[0];
  const foundIds = new Set(result.evidence.map((match) => match.record.id));
  const foundSources = new Set(result.evidence.map((match) => match.record.source));
  const factSupport = scoreFactAccuracy(golden, result);
  const evidenceFound = golden.requiredEvidenceIds.filter((id) => foundIds.has(id)).length;
  const evidenceRecall = evidenceFound / golden.requiredEvidenceIds.length;
  const sourceCoverage =
    golden.requiredSources.filter((source) => foundSources.has(source)).length /
    golden.requiredSources.length;
  if (factSupport !== 1 || sourceCoverage !== 1) {
    throw new Error(
      `HydraDB default-question acceptance failed: fact support ${Math.round(
        factSupport * 100
      )}%, required-source coverage ${Math.round(sourceCoverage * 100)}%.`
    );
  }

  return {
    configured: true,
    authenticated: true,
    demoReady: true,
    nativeReadyConnectorCount: readiness.nativeReadyConnectorCount,
    indexedCanonicalRecords: readiness.indexedCanonicalEvidenceCount,
    searchableCanonicalRecords: readiness.searchableCanonicalEvidenceCount,
    expectedCanonicalRecords: readiness.expectedCanonicalEvidenceCount,
    processedDocuments: readiness.processedDocumentCount,
    expectedDocuments: readiness.expectedDocumentCount,
    smokeQueries: readiness.smokeQueryCount,
    defaultQuestion: {
      factSupport,
      evidenceRecall,
      sourceCoverage,
      evidenceFound,
      evidenceExpected: golden.requiredEvidenceIds.length,
    },
  };
}

export async function main(): Promise<void> {
  await loadLocalEnvironment({ files: [".env.local"] });
  if (!isHydraConfigured()) {
    throw new Error(
      "HydraDB is not configured. Set HYDRADB_API_KEY, HYDRADB_DATABASE, and HYDRADB_COLLECTION.",
    );
  }
  const result = await runHydraCheck({ environment: process.env });
  console.log("HydraDB readiness and default-question acceptance passed.");
  console.table([
    {
      demoReady: result.demoReady,
      nativeReady: result.nativeReadyConnectorCount,
      indexed: `${result.indexedCanonicalRecords}/${result.expectedCanonicalRecords}`,
      searchable: `${result.searchableCanonicalRecords}/${result.expectedCanonicalRecords}`,
      documents: `${result.processedDocuments}/${result.expectedDocuments}`,
      defaultFactSupport: `${Math.round(result.defaultQuestion.factSupport * 100)}%`,
      defaultSourceCoverage: `${Math.round(result.defaultQuestion.sourceCoverage * 100)}%`,
    },
  ]);
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch((error) => {
    console.error(redactSecrets(error));
    process.exitCode = 1;
  });
}
