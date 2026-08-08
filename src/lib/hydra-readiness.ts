import { FIXTURE_BY_ID, GOLDEN_QUESTIONS } from "./fixtures";
import {
  createHydraDBClient,
  extractHydraCanonicalId,
  HydraDBRequestError,
  normalizeHydraEvidence,
} from "./hydradb";
import type {
  HydraConnector,
  HydraConnectorResource,
  HydraContextListData,
  HydraDBClient,
  HydraProvider,
  HydraStatusData,
} from "./hydradb";
import type { EvidenceSource } from "./types";

export type HydraSourceReadinessState = "missing" | "syncing" | "ready" | "degraded";
export type HydraIngestionPath = "native" | "export" | "document";

export interface HydraSourceReadiness {
  source: EvidenceSource;
  state: HydraSourceReadinessState;
  ingestionPath: HydraIngestionPath;
  native: boolean;
  catalogAvailable: boolean;
  connectorCount: number;
  resourceCount: number;
  indexedCanonicalEvidence: number;
  searchableCanonicalEvidence: number;
  expectedCanonicalEvidence: number;
  lastSyncAt?: string;
  errorCode?: string;
}

export type HydraProvenanceIssueCode =
  | "DUPLICATE_CANONICAL_ID"
  | "MISSCOPED_CANONICAL_ID"
  | "SEED_ID_MISMATCH"
  | "INGESTION_PATH_MISMATCH";

export interface HydraProvenanceIssue {
  code: HydraProvenanceIssueCode;
  canonicalId: string;
  source: EvidenceSource;
}

export interface HydraReadiness {
  configured: boolean;
  authenticated: boolean;
  liveEnabled: boolean;
  benchmarkEnabled: boolean;
  database?: string;
  collection?: string;
  nativeReadyConnectorCount: number;
  indexedCanonicalEvidenceCount: number;
  searchableCanonicalEvidenceCount: number;
  expectedCanonicalEvidenceCount: number;
  processedDocumentCount: number;
  expectedDocumentCount: number;
  smokeQueryCount: number;
  provenanceIssues: HydraProvenanceIssue[];
  sources: Record<EvidenceSource, HydraSourceReadiness>;
  demoReady: boolean;
  blockingReasons: string[];
  checkedAt: string;
  errorCode?: string;
}

type ReadinessEnvironment = Record<string, string | undefined>;

export interface BuildHydraReadinessOptions {
  client?: HydraDBClient;
  environment?: ReadinessEnvironment;
  now?: Date;
}

export interface GetHydraReadinessOptions extends BuildHydraReadinessOptions {
  force?: boolean;
  cacheTtlMs?: number;
}

const SOURCES: EvidenceSource[] = ["slack", "github", "linear", "posthog", "document"];
const DEFAULT_CACHE_TTL_MS = 15_000;
const DRIFTLINE_SEED_ID = "driftline-inc-482-v1";
const READY_TOKENS = new Set(["active", "completed", "complete", "ready", "idle", "enabled"]);
const SYNCING_TOKENS = new Set([
  "queued",
  "pending",
  "processing",
  "running",
  "syncing",
  "backfill",
  "backfilling",
  "initializing",
]);
const DEGRADED_TOKENS = new Set([
  "error",
  "failed",
  "degraded",
  "disabled",
  "paused",
  "unauthorized",
]);

export const REQUIRED_CANONICAL_EVIDENCE_IDS = Object.freeze(
  [...new Set(GOLDEN_QUESTIONS.flatMap((question) => question.requiredEvidenceIds))].sort()
);

const REQUIRED_IDS_BY_SOURCE = Object.fromEntries(
  SOURCES.map((source) => [
    source,
    REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) => FIXTURE_BY_ID.get(id)?.source === source),
  ])
) as Record<EvidenceSource, string[]>;

interface CachedReadiness {
  key: string;
  expiresAt: number;
  promise: Promise<HydraReadiness>;
}

let readinessCache: CachedReadiness | undefined;

function runtimeEnvironment(): ReadinessEnvironment {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: ReadinessEnvironment };
  };
  return runtime.process?.env ?? {};
}

function envFlag(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

function safeErrorCode(error: unknown): string {
  if (error instanceof HydraDBRequestError) {
    const code = error.code?.trim().toUpperCase();
    if (code && /^[A-Z0-9_:-]{2,64}$/u.test(code)) return code;
    if (error.status === 401) return "HYDRA_UNAUTHORIZED";
    if (error.status === 403) return "HYDRA_FORBIDDEN";
    if (error.status === 429) return "HYDRA_RATE_LIMITED";
    if (error.status === 503) return "HYDRA_UNAVAILABLE";
    return `HYDRA_HTTP_${error.status}`;
  }
  return "HYDRA_READ_FAILED";
}

function isAuthenticationError(error: unknown): boolean {
  return error instanceof HydraDBRequestError && (error.status === 401 || error.status === 403);
}

function providerName(provider: HydraProvider): string {
  return String(provider.id ?? provider.provider ?? provider.name ?? "").trim().toLowerCase();
}

function providerAvailable(provider: HydraProvider | undefined): boolean {
  if (!provider || provider.available === false) return false;
  const state = String(provider.availability ?? provider.status ?? "available").toLowerCase();
  if (["unavailable", "disabled", "unsupported", "hidden"].includes(state)) return false;
  return !Array.isArray(provider.indexed_object_types) || provider.indexed_object_types.length > 0;
}

export function posthogSupportsNativeAggregates(provider: HydraProvider | undefined): boolean {
  if (!providerAvailable(provider) || !Array.isArray(provider?.indexed_object_types)) return false;
  return provider.indexed_object_types.some((objectType) => {
    const object =
      objectType && typeof objectType === "object"
        ? (objectType as Record<string, unknown>)
        : undefined;
    const label = [
      typeof objectType === "string" ? objectType : undefined,
      object?.id,
      object?.name,
      object?.type,
      object?.object_type,
      object?.stream,
    ]
      .filter((value): value is string => typeof value === "string")
      .join(" ")
      .toLowerCase();
    // The provider seed adapter writes the five aggregate evidence records as
    // annotations, so broader PostHog support (events/flags/dashboards) is not
    // sufficient to call this specific demo path native.
    return /annotation/u.test(label);
  });
}

function connectorId(connector: HydraConnector): string | undefined {
  const value = connector.connector_id ?? connector.id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function connectorProvider(connector: HydraConnector): string {
  return String(connector.provider ?? "").trim().toLowerCase();
}

function connectorMatchesScope(
  connector: HydraConnector,
  database: string | undefined,
  collection: string | undefined
): boolean {
  const connectorDatabase = String(connector.database ?? connector.tenant_id ?? "").trim();
  const connectorCollection = String(
    connector.collection ?? connector.sub_tenant_id ?? ""
  ).trim();
  return (
    (!connectorDatabase || connectorDatabase === database) &&
    (!connectorCollection || connectorCollection === collection)
  );
}

function statusTokens(...values: unknown[]): string[] {
  return values
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => value.toLowerCase().split(/[^a-z]+/u))
    .filter(Boolean);
}

function newestTimestamp(values: Array<string | undefined>): string | undefined {
  return values
    .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function connectorState(
  connector: HydraConnector,
  resources: HydraConnectorResource[],
  resourceReadError?: unknown
): HydraSourceReadinessState {
  if (resourceReadError || String(connector.last_error ?? "").trim()) return "degraded";
  const tokens = statusTokens(
    connector.status,
    connector.sync_status,
    ...resources.map((resource) => resource.status)
  );
  if (tokens.some((token) => DEGRADED_TOKENS.has(token))) return "degraded";
  if (tokens.some((token) => SYNCING_TOKENS.has(token))) return "syncing";
  if (resources.length === 0) return "syncing";
  if (
    tokens.some((token) => READY_TOKENS.has(token)) ||
    Boolean(connector.last_successful_sync_at) ||
    resources.some((resource) => Boolean(resource.provider_cursor))
  ) {
    return "ready";
  }
  return "syncing";
}

async function listAllContext(client: HydraDBClient): Promise<HydraContextListData> {
  const sources: HydraContextListData["sources"] = [];
  let page = 1;
  let latest: HydraContextListData = { sources: [], total: 0 };
  do {
    latest = await client.listContext({
      page,
      pageSize: 100,
      includeFields: [
        "id",
        "source_id",
        "title",
        "type",
        "url",
        "metadata",
        "additional_metadata",
        "content",
        "indexing_status",
      ],
    });
    sources.push(...latest.sources);
    page += 1;
  } while (latest.pagination?.has_next === true && page <= 10);
  return { ...latest, sources, total: latest.total || sources.length };
}

function contextCanonicalId(source: HydraContextListData["sources"][number]): string | undefined {
  return extractHydraCanonicalId(
    source.id,
    source.source_id,
    source.metadata,
    source.additional_metadata,
    source.title,
    source.content,
    source.text,
    source.body
  );
}

interface HydraSmokeResult {
  searchableBySource: Record<EvidenceSource, Set<string>>;
  errors: Partial<Record<EvidenceSource, unknown>>;
  queryCount: number;
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function smokeSearchRequiredEvidence(client: HydraDBClient): Promise<HydraSmokeResult> {
  const searchableBySource = Object.fromEntries(
    SOURCES.map((source) => [source, new Set<string>()])
  ) as Record<EvidenceSource, Set<string>>;
  const errors: Partial<Record<EvidenceSource, unknown>> = {};
  await mapBounded(SOURCES, 3, async (source) => {
    const expectedIds = REQUIRED_IDS_BY_SOURCE[source];
    const query = [
      `Driftline ${source} seeded evidence exact identity check.`,
      "Find records whose fixture_id or source_record_id is one of:",
      expectedIds.join(" "),
    ].join(" ");
    try {
      const data = await client.fullRecall(query, {
        mode: "fast",
        maxResults: 50,
        graphContext: false,
        recencyBias: 0,
      });
      const expected = new Set(expectedIds);
      for (const match of normalizeHydraEvidence(data).evidence) {
        if (match.record.source === source && expected.has(match.record.id)) {
          searchableBySource[source].add(match.record.id);
        }
      }
    } catch (error) {
      errors[source] = error;
    }
  });
  return { searchableBySource, errors, queryCount: SOURCES.length };
}

function contextMarker(
  source: HydraContextListData["sources"][number],
  key: "seed_id" | "ingestion_path"
): string | undefined {
  const metadata = {
    ...(source.metadata ?? {}),
    ...(source.additional_metadata ?? {}),
  };
  const direct = metadata[key] ?? source[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const strings: string[] = [];
  const collectStrings = (value: unknown, depth = 0) => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === "string") {
      strings.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => collectStrings(item, depth + 1));
      return;
    }
    if (typeof value === "object") {
      Object.values(value as Record<string, unknown>).forEach((item) =>
        collectStrings(item, depth + 1)
      );
    }
  };
  [source.title, source.content, source.text, source.body, source.description].forEach((value) =>
    collectStrings(value)
  );
  const text = strings.join("\n");
  const match = text.match(new RegExp(`(?:^|[\\s{[,])${key}\\s*[:=]\\s*["']?([a-z0-9._:-]+)`, "i"));
  return match?.[1];
}

function detectProvenanceIssues(
  context: HydraContextListData,
  database: string | undefined,
  collection: string | undefined,
  ingestionPaths: Record<EvidenceSource, HydraIngestionPath>
): HydraProvenanceIssue[] {
  const byCanonicalId = new Map<
    string,
    Array<HydraContextListData["sources"][number]>
  >();
  for (const source of context.sources) {
    const canonicalId = contextCanonicalId(source);
    if (!canonicalId || !REQUIRED_CANONICAL_EVIDENCE_IDS.includes(canonicalId)) continue;
    const current = byCanonicalId.get(canonicalId) ?? [];
    current.push(source);
    byCanonicalId.set(canonicalId, current);
  }

  const issues: HydraProvenanceIssue[] = [];
  const add = (code: HydraProvenanceIssueCode, canonicalId: string) => {
    const source = FIXTURE_BY_ID.get(canonicalId)?.source;
    if (
      source &&
      !issues.some((issue) => issue.code === code && issue.canonicalId === canonicalId)
    ) {
      issues.push({ code, canonicalId, source });
    }
  };
  for (const [canonicalId, records] of byCanonicalId) {
    if (records.length > 1) add("DUPLICATE_CANONICAL_ID", canonicalId);
    for (const record of records) {
      const recordDatabase = String(record.database ?? record.tenant_id ?? "").trim();
      const recordCollection = String(record.collection ?? record.sub_tenant_id ?? "").trim();
      if (
        (recordDatabase && database && recordDatabase !== database) ||
        (recordCollection && collection && recordCollection !== collection)
      ) {
        add("MISSCOPED_CANONICAL_ID", canonicalId);
      }
      if (contextMarker(record, "seed_id") !== DRIFTLINE_SEED_ID) {
        add("SEED_ID_MISMATCH", canonicalId);
      }
      const evidenceSource = FIXTURE_BY_ID.get(canonicalId)?.source;
      const actualPath = contextMarker(record, "ingestion_path");
      if (evidenceSource === "document" && actualPath !== "document_upload_v1") {
        add("INGESTION_PATH_MISMATCH", canonicalId);
      } else if (
        evidenceSource === "posthog" &&
        ((ingestionPaths.posthog === "export" && actualPath !== "posthog_export_v1") ||
          (ingestionPaths.posthog === "native" && actualPath === "posthog_export_v1"))
      ) {
        add("INGESTION_PATH_MISMATCH", canonicalId);
      }
    }
  }
  return issues.sort(
    (a, b) => a.canonicalId.localeCompare(b.canonicalId) || a.code.localeCompare(b.code)
  );
}

function statusIsProcessed(status: NonNullable<HydraStatusData["statuses"]>[number]): boolean {
  const value = String(status.indexing_status ?? status.status ?? "").toLowerCase();
  return value === "completed" || value === "complete";
}

function emptySources(): Record<EvidenceSource, HydraSourceReadiness> {
  return Object.fromEntries(
    SOURCES.map((source) => [
      source,
      {
        source,
        state: "missing",
        ingestionPath: source === "document" ? "document" : "native",
        native: source !== "document",
        catalogAvailable: source === "document",
        connectorCount: 0,
        resourceCount: 0,
        indexedCanonicalEvidence: 0,
        searchableCanonicalEvidence: 0,
        expectedCanonicalEvidence: REQUIRED_IDS_BY_SOURCE[source].length,
      } satisfies HydraSourceReadiness,
    ])
  ) as Record<EvidenceSource, HydraSourceReadiness>;
}

export async function buildHydraReadiness(
  options: BuildHydraReadinessOptions = {}
): Promise<HydraReadiness> {
  const environment = options.environment ?? runtimeEnvironment();
  const configured = Boolean(
    options.client ||
      (environment.HYDRADB_API_KEY?.trim() &&
        environment.HYDRADB_DATABASE?.trim() &&
        environment.HYDRADB_COLLECTION?.trim())
  );
  const database = environment.HYDRADB_DATABASE?.trim();
  const collection = environment.HYDRADB_COLLECTION?.trim();
  const liveEnabled = envFlag(environment.DRIFTLINE_ENABLE_LIVE);
  const benchmarkEnabled = envFlag(environment.DRIFTLINE_ENABLE_LIVE_BENCHMARK);
  const checkedAt = (options.now ?? new Date()).toISOString();
  const base: HydraReadiness = {
    configured,
    authenticated: false,
    liveEnabled,
    benchmarkEnabled,
    ...(database ? { database } : {}),
    ...(collection ? { collection } : {}),
    nativeReadyConnectorCount: 0,
    indexedCanonicalEvidenceCount: 0,
    searchableCanonicalEvidenceCount: 0,
    expectedCanonicalEvidenceCount: REQUIRED_CANONICAL_EVIDENCE_IDS.length,
    processedDocumentCount: 0,
    expectedDocumentCount: REQUIRED_IDS_BY_SOURCE.document.length,
    smokeQueryCount: 0,
    provenanceIssues: [],
    sources: emptySources(),
    demoReady: false,
    blockingReasons: [],
    checkedAt,
  };
  if (!configured) {
    return {
      ...base,
      blockingReasons: ["HydraDB API key, database, and collection are not configured."],
      errorCode: "HYDRA_NOT_CONFIGURED",
    };
  }

  const client = options.client ?? createHydraDBClient();
  const [
    providerResult,
    posthogProviderResult,
    connectorResult,
    contextResult,
    smokeResult,
  ] = await Promise.allSettled([
    client.getProviderCatalog(),
    client.getProviderCatalog("posthog"),
    client.listConnectors(),
    listAllContext(client),
    smokeSearchRequiredEvidence(client),
  ]);
  const posthogNotSupported =
    posthogProviderResult.status === "rejected" &&
    posthogProviderResult.reason instanceof HydraDBRequestError &&
    posthogProviderResult.reason.status === 404;
  const rejected = [
    providerResult,
    ...(posthogNotSupported ? [] : [posthogProviderResult]),
    connectorResult,
    contextResult,
    smokeResult,
  ].filter((result): result is PromiseRejectedResult => result.status === "rejected");
  const authError = rejected.find((result) => isAuthenticationError(result.reason));
  let authenticated = !authError && rejected.length < 3;
  let overallError = authError?.reason ?? rejected[0]?.reason;
  const providers = providerResult.status === "fulfilled" ? providerResult.value : [];
  const posthogProvider =
    posthogProviderResult.status === "fulfilled"
      ? posthogProviderResult.value.find((provider) => providerName(provider) === "posthog")
      : undefined;
  const posthogCapabilityError =
    posthogProviderResult.status === "rejected" && !posthogNotSupported
      ? posthogProviderResult.reason
      : undefined;
  const connectors = connectorResult.status === "fulfilled" ? connectorResult.value : [];
  const context =
    contextResult.status === "fulfilled" ? contextResult.value : { sources: [], total: 0 };
  const smoke =
    smokeResult.status === "fulfilled"
      ? smokeResult.value
      : {
          searchableBySource: Object.fromEntries(
            SOURCES.map((source) => [source, new Set<string>()])
          ) as Record<EvidenceSource, Set<string>>,
          errors: {} as Partial<Record<EvidenceSource, unknown>>,
          queryCount: 0,
        };

  const scopedConnectors = connectors.filter((connector) =>
    connectorMatchesScope(connector, database, collection)
  );
  const resourceEntries = await Promise.all(
    scopedConnectors.map(async (connector) => {
      const id = connectorId(connector);
      if (!id) return { connector, resources: [] as HydraConnectorResource[] };
      try {
        return { connector, resources: await client.listConnectorResources(id) };
      } catch (error) {
        return { connector, resources: [] as HydraConnectorResource[], error };
      }
    })
  );

  const indexedIds = new Set(
    context.sources.map(contextCanonicalId).filter((id): id is string => Boolean(id))
  );
  const documentIds = REQUIRED_IDS_BY_SOURCE.document;
  let documentStatuses: HydraStatusData = { statuses: [] };
  let documentStatusError: unknown;
  if (contextResult.status === "fulfilled") {
    try {
      documentStatuses = await client.getContextStatus(documentIds);
    } catch (error) {
      documentStatusError = error;
    }
  }
  const secondaryAuthError =
    resourceEntries.find((entry) => isAuthenticationError(entry.error))?.error ??
    (isAuthenticationError(documentStatusError) ? documentStatusError : undefined) ??
    Object.values(smoke.errors).find(isAuthenticationError) ??
    (isAuthenticationError(posthogCapabilityError) ? posthogCapabilityError : undefined);
  if (secondaryAuthError) {
    authenticated = false;
    overallError = secondaryAuthError;
  }
  overallError ??= Object.values(smoke.errors)[0];
  const statusesById = new Map(
    (documentStatuses.statuses ?? [])
      .filter((status) => typeof status.id === "string")
      .map((status) => [status.id as string, status])
  );
  const processedDocumentCount = documentIds.filter((id) => {
    if (!indexedIds.has(id)) return false;
    const status = statusesById.get(id);
    return Boolean(status && statusIsProcessed(status));
  }).length;

  const ingestionPaths = Object.fromEntries(
    SOURCES.map((source) => {
      if (source === "document") return [source, "document"];
      const catalogProvider =
        source === "posthog"
          ? posthogProvider
          : providers.find((provider) => providerName(provider) === source);
      const catalogAvailable =
        source === "posthog"
          ? posthogSupportsNativeAggregates(catalogProvider)
          : providerAvailable(catalogProvider);
      return [source, source === "posthog" && !catalogAvailable ? "export" : "native"];
    })
  ) as Record<EvidenceSource, HydraIngestionPath>;
  const provenanceIssues = detectProvenanceIssues(
    context,
    database,
    collection,
    ingestionPaths
  );

  const sourceReadiness = emptySources();
  let nativeReadyConnectorCount = 0;
  let nativeReadySourceCount = 0;
  for (const source of SOURCES) {
    const expectedIds = REQUIRED_IDS_BY_SOURCE[source];
    const indexedCanonicalEvidence = expectedIds.filter((id) => indexedIds.has(id)).length;
    const searchableCanonicalEvidence = smoke.searchableBySource[source].size;
    const sourceProvenanceIssues = provenanceIssues.filter((issue) => issue.source === source);
    const smokeError = smoke.errors[source];
    if (source === "document") {
      sourceReadiness.document = {
        ...sourceReadiness.document,
        state:
          smokeError || sourceProvenanceIssues.length > 0
            ? "degraded"
            : documentStatusError && processedDocumentCount < expectedIds.length
            ? "degraded"
            : processedDocumentCount === expectedIds.length &&
                searchableCanonicalEvidence === expectedIds.length
              ? "ready"
              : indexedCanonicalEvidence > 0 || searchableCanonicalEvidence > 0
                ? "syncing"
                : "missing",
        indexedCanonicalEvidence,
        searchableCanonicalEvidence,
        ...(smokeError || documentStatusError
          ? { errorCode: safeErrorCode(smokeError ?? documentStatusError) }
          : sourceProvenanceIssues.length > 0
            ? { errorCode: "HYDRA_PROVENANCE_INVALID" }
            : {}),
      };
      continue;
    }

    const catalogProvider =
      source === "posthog"
        ? posthogProvider
        : providers.find((provider) => providerName(provider) === source);
    const catalogAvailable =
      source === "posthog"
        ? posthogSupportsNativeAggregates(catalogProvider)
        : providerAvailable(catalogProvider);
    const ingestionPath = ingestionPaths[source];
    const entries = resourceEntries.filter(
      ({ connector }) => connectorProvider(connector) === source
    );
    const states = entries.map(({ connector, resources, error }) =>
      connectorState(connector, resources, error)
    );
    const readyConnectorCount = states.filter((state) => state === "ready").length;
    const hasAllEvidence =
      indexedCanonicalEvidence === expectedIds.length &&
      searchableCanonicalEvidence === expectedIds.length;
    let state: HydraSourceReadinessState;
    if (
      smokeError ||
      sourceProvenanceIssues.length > 0 ||
      (source === "posthog" && posthogCapabilityError)
    ) {
      state = "degraded";
    } else if (ingestionPath === "export") {
      state = hasAllEvidence ? "ready" : indexedCanonicalEvidence > 0 ? "syncing" : "missing";
    } else if (!catalogAvailable || entries.length === 0) {
      state = "missing";
    } else if (states.includes("degraded")) {
      state = "degraded";
    } else if (readyConnectorCount > 0 && hasAllEvidence) {
      state = "ready";
    } else {
      state = "syncing";
    }
    if (ingestionPath === "native") {
      nativeReadyConnectorCount += readyConnectorCount;
      if (state === "ready") nativeReadySourceCount += 1;
    }
    const entryError = entries.find((entry) => entry.error)?.error;
    const lastSyncAt = newestTimestamp(
      entries.flatMap(({ connector }) => [
        connector.last_successful_sync_at,
        connector.last_attempted_sync_at,
      ])
    );
    sourceReadiness[source] = {
      source,
      state,
      ingestionPath,
      native: ingestionPath === "native",
      catalogAvailable,
      connectorCount: entries.length,
      resourceCount: entries.reduce((sum, entry) => sum + entry.resources.length, 0),
      indexedCanonicalEvidence,
      searchableCanonicalEvidence,
      expectedCanonicalEvidence: expectedIds.length,
      ...(lastSyncAt ? { lastSyncAt } : {}),
      ...(smokeError || entryError || (source === "posthog" && posthogCapabilityError)
        ? { errorCode: safeErrorCode(smokeError ?? entryError ?? posthogCapabilityError) }
        : sourceProvenanceIssues.length > 0
          ? { errorCode: "HYDRA_PROVENANCE_INVALID" }
        : entries.some(({ connector }) => String(connector.last_error ?? "").trim())
          ? { errorCode: "CONNECTOR_SYNC_ERROR" }
          : {}),
    };
  }

  const indexedCanonicalEvidenceCount = REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) =>
    indexedIds.has(id)
  ).length;
  const searchableIds = new Set(
    SOURCES.flatMap((source) => [...smoke.searchableBySource[source]])
  );
  const searchableCanonicalEvidenceCount = REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) =>
    searchableIds.has(id)
  ).length;
  const allSourcesSearchable = SOURCES.every(
    (source) =>
      sourceReadiness[source].searchableCanonicalEvidence ===
      REQUIRED_IDS_BY_SOURCE[source].length
  );
  const blockingReasons: string[] = [];
  if (!authenticated) blockingReasons.push("HydraDB authentication could not be verified.");
  if (!liveEnabled) blockingReasons.push("Live HydraDB mode is disabled by configuration.");
  if (nativeReadySourceCount < 3) {
    blockingReasons.push("At least three distinct native connector sources must be ready.");
  }
  if (!allSourcesSearchable) {
    blockingReasons.push("All five evidence source families must be searchable.");
  }
  if (SOURCES.some((source) => sourceReadiness[source].state === "degraded")) {
    blockingReasons.push("One or more evidence sources are degraded.");
  }
  if (searchableCanonicalEvidenceCount < REQUIRED_CANONICAL_EVIDENCE_IDS.length) {
    blockingReasons.push(
      `Smoke queries retrieved only ${searchableCanonicalEvidenceCount} of ${REQUIRED_CANONICAL_EVIDENCE_IDS.length} required evidence IDs.`
    );
  }
  if (processedDocumentCount < documentIds.length) {
    blockingReasons.push(`All ${documentIds.length} required documents must finish indexing.`);
  }
  if (indexedCanonicalEvidenceCount < REQUIRED_CANONICAL_EVIDENCE_IDS.length) {
    blockingReasons.push(
      `Only ${indexedCanonicalEvidenceCount} of ${REQUIRED_CANONICAL_EVIDENCE_IDS.length} required evidence IDs are discoverable.`
    );
  }
  if (provenanceIssues.length > 0) {
    blockingReasons.push(
      `${provenanceIssues.length} duplicate, scope, seed, or ingestion-path provenance issue(s) must be resolved.`
    );
  }

  return {
    ...base,
    authenticated,
    nativeReadyConnectorCount,
    indexedCanonicalEvidenceCount,
    searchableCanonicalEvidenceCount,
    processedDocumentCount,
    smokeQueryCount: smoke.queryCount,
    provenanceIssues,
    sources: sourceReadiness,
    demoReady: blockingReasons.length === 0,
    blockingReasons,
    ...(overallError ? { errorCode: safeErrorCode(overallError) } : {}),
  };
}

export async function getHydraReadiness(
  options: GetHydraReadinessOptions = {}
): Promise<HydraReadiness> {
  const environment = options.environment ?? runtimeEnvironment();
  const ttl = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  if (options.client || options.force || ttl === 0) return buildHydraReadiness(options);
  const key = [
    environment.HYDRADB_DATABASE?.trim() ?? "",
    environment.HYDRADB_COLLECTION?.trim() ?? "",
    envFlag(environment.DRIFTLINE_ENABLE_LIVE),
    envFlag(environment.DRIFTLINE_ENABLE_LIVE_BENCHMARK),
    Boolean(environment.HYDRADB_API_KEY?.trim()),
  ].join("|");
  const now = Date.now();
  if (readinessCache?.key === key && readinessCache.expiresAt > now) {
    return readinessCache.promise;
  }
  const promise = buildHydraReadiness(options);
  readinessCache = { key, expiresAt: now + ttl, promise };
  return promise;
}

export function resetHydraReadinessCache(): void {
  readinessCache = undefined;
}
