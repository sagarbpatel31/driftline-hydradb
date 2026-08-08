import { pathToFileURL } from "node:url";

import { FIXTURE_RECORDS } from "../src/lib/fixtures";
import {
  createHydraDBClient,
  isHydraConfigured,
  type HydraAppKnowledgeItem,
  type HydraDBClient,
  type HydraProvider,
} from "../src/lib/hydradb";
import { posthogSupportsNativeAggregates } from "../src/lib/hydra-readiness";
import { loadLocalEnvironment } from "./env";
import { fixtureBody, SEED_ID } from "./seed/markers";
import { readSeedState, seedStatePath } from "./seed/state";
import type { SeedStateEntry } from "./seed/types";

export const POSTHOG_EXPORT_INGESTION_PATH = "posthog_export_v1";

const POSTHOG_RECORDS = FIXTURE_RECORDS.filter((record) => record.source === "posthog");
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

type ExportClient = Pick<HydraDBClient, "getProviderCatalog" | "ingestAppKnowledge">;

export interface IngestPostHogExportOptions {
  apply: boolean;
  cwd?: string;
  client?: ExportClient;
  log?: (message: string) => void;
}

export interface PostHogExportResult {
  mode: "dry-run" | "apply" | "native-supported";
  decision: "export" | "native";
  expected: number;
  submitted: number;
  accepted: number;
  failed: number;
  providerReferencesRetained: number;
}

function providerLabel(provider: HydraProvider): string {
  return String(provider.id ?? provider.provider ?? provider.name ?? "")
    .trim()
    .toLowerCase();
}

function postHogProvider(catalog: readonly HydraProvider[]): HydraProvider | undefined {
  return catalog.find((provider) => providerLabel(provider).includes("posthog"));
}

/**
 * Seed state is local and non-secret, but URLs are still stripped of credentials,
 * query parameters, and fragments before becoming indexed metadata.
 */
function safeProviderUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    if (parsed.username || parsed.password) return undefined;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function safeProviderReference(
  entry: SeedStateEntry | undefined,
): { providerId?: string; url?: string } {
  if (!entry || entry.provider !== "posthog") return {};
  const providerId = PROVIDER_ID_PATTERN.test(entry.providerId) ? entry.providerId : undefined;
  const url = safeProviderUrl(entry.url);
  return {
    ...(providerId ? { providerId } : {}),
    ...(url ? { url } : {}),
  };
}

export function buildPostHogExportItems(
  stateEntries: Readonly<Record<string, SeedStateEntry>> = {},
): HydraAppKnowledgeItem[] {
  if (POSTHOG_RECORDS.length !== 5) {
    throw new Error(`PostHog export requires exactly five fixtures; found ${POSTHOG_RECORDS.length}.`);
  }
  if (new Set(POSTHOG_RECORDS.map((record) => record.id)).size !== POSTHOG_RECORDS.length) {
    throw new Error("PostHog export fixture IDs must be unique.");
  }

  return POSTHOG_RECORDS.map((record) => {
    const reference = safeProviderReference(stateEntries[record.id]);
    const citationUrl = reference.url ?? record.url;
    return {
      id: record.id,
      title: record.title,
      type: "posthog_export",
      url: citationUrl,
      timestamp: record.occurredAt,
      content: {
        text: `${fixtureBody(record)}\ningestion_path=${POSTHOG_EXPORT_INGESTION_PATH}`,
      },
      additional_metadata: {
        ...record.metadata,
        seed_id: SEED_ID,
        fixture_id: record.id,
        fixture_occurred_at: record.occurredAt,
        fixture_actor: record.author,
        fixture_note: "synthetic narrative; provider actor is the authenticated seed account",
        source: "posthog",
        app_kind: record.kind,
        ingestion_path: POSTHOG_EXPORT_INGESTION_PATH,
        synthetic_data: true,
        indexed_at: record.indexedAt,
        freshness: record.freshness,
        confidence: record.confidence,
        entities: record.entities,
        tags: record.tags,
        ...(reference.providerId
          ? { provider_object_id: reference.providerId }
          : {}),
        ...(reference.url ? { provider_url: reference.url } : {}),
        citation_origin: reference.url ? "provider_seed_state" : "synthetic_fixture",
      },
      relations: { ids: [...record.relatedIds] },
    };
  });
}

export async function ingestPostHogExport(
  options: IngestPostHogExportOptions,
): Promise<PostHogExportResult> {
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? console.log;
  const client = options.client ?? createHydraDBClient();

  // The authenticated runtime catalog is the authority. We never infer native
  // support from docs, a stale allowlist, or the presence of PostHog seed data.
  const catalog = await client.getProviderCatalog("posthog");
  const provider = postHogProvider(catalog);
  if (posthogSupportsNativeAggregates(provider)) {
    log(
      "PostHog export refused: HydraDB reports native annotation support. Use the dashboard connector to avoid duplicate evidence.",
    );
    return {
      mode: "native-supported",
      decision: "native",
      expected: POSTHOG_RECORDS.length,
      submitted: 0,
      accepted: 0,
      failed: 0,
      providerReferencesRetained: 0,
    };
  }

  const state = await readSeedState(seedStatePath(cwd));
  const items = buildPostHogExportItems(state.entries);
  const providerReferencesRetained = items.filter(
    (item) =>
      typeof item.additional_metadata?.provider_object_id === "string" &&
      typeof item.additional_metadata?.provider_url === "string",
  ).length;

  if (!options.apply) {
    log(
      providerReferencesRetained === items.length
        ? `Dry run: HydraDB lacks native PostHog annotation coverage; ${items.length} verified ${POSTHOG_EXPORT_INGESTION_PATH} records are ready.`
        : `Dry run blocked: ${providerReferencesRetained}/${items.length} PostHog annotations have owned seed-state IDs and URLs. Seed/reconcile PostHog first.`,
    );
    log("No HydraDB write was made. Pass --apply to upsert the aggregate export.");
    return {
      mode: "dry-run",
      decision: "export",
      expected: items.length,
      submitted: 0,
      accepted: 0,
      failed: 0,
      providerReferencesRetained,
    };
  }

  if (providerReferencesRetained !== items.length) {
    throw new Error(
      `PostHog export requires all ${items.length} owned annotation IDs and URLs in local seed state.`,
    );
  }

  const response = await client.ingestAppKnowledge(items, { upsert: true });
  const returned = response.results ?? [];
  if (returned.length !== items.length) {
    throw new Error(
      `HydraDB returned ${returned.length}/${items.length} PostHog export results; acceptance is ambiguous.`,
    );
  }
  const failed = returned.filter((result) => result.error).length;
  const accepted = returned.length - failed;
  log(
    `HydraDB PostHog export: ${items.length} submitted, ${accepted} accepted, ${failed} failed (${POSTHOG_EXPORT_INGESTION_PATH}).`,
  );
  if (failed > 0) {
    throw new Error(`HydraDB reported ${failed} failed PostHog export item(s).`);
  }
  return {
    mode: "apply",
    decision: "export",
    expected: items.length,
    submitted: items.length,
    accepted,
    failed,
    providerReferencesRetained,
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const unknown = argv.filter((argument) => argument !== "--apply");
  if (unknown.length > 0) {
    throw new Error(`Unknown PostHog export argument: ${unknown.join(", ")}.`);
  }
  await loadLocalEnvironment({ files: [".env.local"] });
  if (!isHydraConfigured()) {
    throw new Error(
      "HydraDB is not configured. Set HYDRADB_API_KEY, HYDRADB_DATABASE, and HYDRADB_COLLECTION.",
    );
  }
  await ingestPostHogExport({ apply: argv.includes("--apply") });
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch(() => {
    // Do not echo upstream payloads: an ingestion error may include indexed
    // evidence, and credentials are intentionally never part of script output.
    console.error("PostHog export ingestion failed. Check local HydraDB configuration and status.");
    process.exitCode = 1;
  });
}
