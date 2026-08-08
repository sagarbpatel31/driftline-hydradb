import { readFile } from "node:fs/promises";

import { FIXTURE_BY_ID, FIXTURE_RECORDS, SOURCE_LABELS } from "../src/lib/fixtures";
import { createHydraDBClient, isHydraConfigured } from "../src/lib/hydradb";
import { loadLocalEnvironment } from "./env";

await loadLocalEnvironment({ files: [".env.local"] });

if (!isHydraConfigured()) {
  throw new Error(
    "HydraDB is not configured. Set HYDRADB_API_KEY, HYDRADB_DATABASE, and HYDRADB_COLLECTION before ingesting.",
  );
}

const fixtureCollection = process.env.HYDRADB_FIXTURE_COLLECTION?.trim();
const liveCollection = process.env.HYDRADB_COLLECTION?.trim();
if (!fixtureCollection) {
  throw new Error(
    "Set HYDRADB_FIXTURE_COLLECTION before full fixture ingestion. It must be isolated from the connector-backed collection.",
  );
}
if (fixtureCollection === liveCollection) {
  throw new Error(
    "HYDRADB_FIXTURE_COLLECTION must differ from HYDRADB_COLLECTION to prevent duplicate evidence.",
  );
}

const sourceCounts = FIXTURE_RECORDS.reduce<Record<string, number>>((counts, record) => {
  counts[record.source] = (counts[record.source] ?? 0) + 1;
  return counts;
}, {});

console.log(`Preparing ${FIXTURE_RECORDS.length} safe synthetic evidence objects:`);
console.table(
  Object.entries(sourceCounts).map(([source, count]) => ({
    connector: SOURCE_LABELS[source as keyof typeof SOURCE_LABELS] ?? source,
    records: count,
  })),
);

const client = createHydraDBClient();
const connectorRecords = FIXTURE_RECORDS.filter((record) => record.source !== "document");
const connectorResult = await client.ingestFixtureCorpus(connectorRecords, {
  collection: fixtureCollection,
});

const documentFiles = [
  ["document-checkout-v1", "checkout-architecture-v1.md"],
  ["document-adr-027", "adr-027.md"],
  ["document-eu-rollout-runbook", "eu-checkout-rollout-runbook.md"],
  ["document-vat-contract-v3", "vat-service-v3-contract.md"],
] as const;

const documentResults = [];
for (const [id, filename] of documentFiles) {
  const record = FIXTURE_BY_ID.get(id);
  if (!record) throw new Error(`Missing fixture metadata for ${id}.`);
  const bytes = await readFile(new URL(`../fixtures/documents/${filename}`, import.meta.url));
  documentResults.push(
    await client.ingestFile(
      {
        file: new Blob([new Uint8Array(bytes)], { type: "text/markdown" }),
        filename,
        id,
        title: record.title,
        relations: record.relatedIds,
        additionalMetadata: {
          fixture_id: record.id,
          source: record.source,
          author: record.author,
          freshness: record.freshness,
          kind: record.kind,
        },
      },
      { collection: fixtureCollection },
    ),
  );
}

const results = [
  ...(connectorResult.results ?? []),
  ...documentResults.flatMap((result) => result.results ?? []),
];
const accepted = results.filter((item) => !item.error).length;
const failed = results.filter((item) => item.error).length;

console.log(
  `HydraDB accepted ${accepted} context objects, including ${documentFiles.length} parsed Markdown documents; ${failed} reported an ingestion error.`,
);
if (failed > 0) {
  console.log("Inspect the per-object errors below before querying:");
  console.dir(results.filter((item) => item.error), { depth: 4 });
  process.exitCode = 1;
}
