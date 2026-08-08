import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { FIXTURE_BY_ID } from "../src/lib/fixtures";
import { createHydraDBClient, isHydraConfigured, type HydraDBClient } from "../src/lib/hydradb";
import { loadLocalEnvironment, redactSecrets } from "./env";
import { markerLines, SEED_ID } from "./seed/markers";

export const DOCUMENT_FIXTURES = [
  ["document-checkout-v1", "checkout-architecture-v1.md"],
  ["document-adr-027", "adr-027.md"],
  ["document-eu-rollout-runbook", "eu-checkout-rollout-runbook.md"],
  ["document-vat-contract-v3", "vat-service-v3-contract.md"],
] as const;

export interface IngestDocumentsOptions {
  apply: boolean;
  cwd?: string;
  client?: Pick<HydraDBClient, "ingestFile">;
  log?: (message: string) => void;
}

export async function ingestDocuments(options: IngestDocumentsOptions) {
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? console.log;
  if (!options.apply) {
    log(`Dry run: ${DOCUMENT_FIXTURES.length} Markdown documents are ready for seed_id=${SEED_ID}.`);
    log("No HydraDB API was called. Pass --apply to ingest documents.");
    return { mode: "dry-run" as const, accepted: 0, failed: 0 };
  }
  if (!options.client && !isHydraConfigured()) {
    throw new Error(
      "HydraDB is not configured. Set HYDRADB_API_KEY, HYDRADB_DATABASE, and HYDRADB_COLLECTION.",
    );
  }
  const client = options.client ?? createHydraDBClient();
  const results = [];
  for (const [id, filename] of DOCUMENT_FIXTURES) {
    const record = FIXTURE_BY_ID.get(id);
    if (!record || record.source !== "document") throw new Error(`Missing document fixture ${id}.`);
    const bytes = await readFile(resolve(cwd, "fixtures/documents", filename));
    const result = await client.ingestFile({
      file: new Blob([new Uint8Array(bytes)], { type: "text/markdown" }),
      filename,
      id,
      title: record.title,
      relations: record.relatedIds,
      additionalMetadata: {
        seed_id: SEED_ID,
        fixture_id: record.id,
        fixture_occurred_at: record.occurredAt,
        fixture_actor: record.author,
        fixture_markers: markerLines(record),
        source: record.source,
        app_kind: record.kind,
        freshness: record.freshness,
        ingestion_path: "document_upload_v1",
      },
    });
    results.push(...(result.results ?? []));
  }
  const failed = results.filter((result) => result.error).length;
  const accepted = results.length - failed;
  log(`HydraDB document ingestion: ${accepted} accepted, ${failed} failed.`);
  if (failed > 0) throw new Error(`${failed} document ingestion result(s) reported an error.`);
  return { mode: "apply" as const, accepted, failed };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const unknown = argv.filter((argument) => argument !== "--apply");
  if (unknown.length > 0) throw new Error(`Unknown ingestion argument: ${unknown.join(", ")}.`);
  await loadLocalEnvironment({ files: [".env.local"] });
  await ingestDocuments({ apply: argv.includes("--apply") });
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch((error) => {
    console.error(redactSecrets(error));
    process.exitCode = 1;
  });
}
