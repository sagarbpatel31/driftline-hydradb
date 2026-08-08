import { FIXTURE_BY_ID, FIXTURE_RECORDS } from "./fixtures";
import {
  assessHopEvidenceSufficiency,
  composeInvestigationResult,
  planInvestigation,
} from "./retrieval";
import type {
  EvidenceMatch,
  EvidenceRecord,
  EvidenceSource,
  InvestigationResult,
  JsonValue,
  RetrievalMode,
  RetrievalStrategy,
  RetrievalTrace,
} from "./types";

const DEFAULT_BASE_URL = "https://api.hydradb.com";
const API_VERSION = "2";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type RuntimeEnvironment = Record<string, string | undefined>;

interface ResolvedHydraConfig {
  apiKey: string;
  database: string;
  collection: string;
  baseUrl: string;
  fetchImpl: FetchLike;
}

export interface HydraDBClientOptions {
  /** Server-only override intended for tests and deployment adapters. */
  apiKey?: string;
  database?: string;
  collection?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

export interface HydraErrorBody {
  code?: string;
  message?: string;
  details?: unknown;
}

export interface HydraEnvelope<T> {
  success: boolean;
  data: T;
  error?: HydraErrorBody | string | null;
  meta?: Record<string, unknown>;
}

export interface HydraChunk {
  id?: string;
  chunk_id?: string;
  chunk_uuid?: string;
  source_id?: string;
  document_id?: string;
  source_title?: string;
  source_type?: string;
  source_last_updated_time?: string;
  source_upload_time?: string;
  content?: string;
  chunk_content?: string;
  text?: string;
  score?: number;
  relevancy_score?: number;
  metadata?: Record<string, unknown>;
  additional_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HydraSource {
  id?: string;
  source_id?: string;
  title?: string;
  url?: string;
  description?: string;
  type?: string;
  timestamp?: string;
  app_external_id?: string;
  app_kind?: string;
  app_provider?: string;
  metadata?: Record<string, unknown>;
  additional_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HydraQueryData {
  chunks: HydraChunk[];
  sources?: HydraSource[];
  graph_context?: {
    query_paths?: unknown[];
    chunk_relations?: unknown[];
    chunk_id_to_group_ids?: Record<string, string[]>;
    [key: string]: unknown;
  };
  additional_context?: unknown;
  [key: string]: unknown;
}

export interface HydraRecallOptions {
  mode?: RetrievalMode;
  maxResults?: number;
  alpha?: number | "auto";
  recencyBias?: number;
  graphContext?: boolean;
  metadataFilters?: Record<string, JsonValue>;
  additionalContext?: string;
  collections?: string[] | Record<string, number>;
}

export interface HydraAppKnowledgeItem {
  id: string;
  database?: string;
  collection?: string;
  title: string;
  type: string;
  url?: string;
  timestamp?: string;
  content: {
    text?: string;
    markdown?: string;
  };
  additional_metadata?: Record<string, JsonValue>;
  relations?: { ids: string[] };
  [key: string]: unknown;
}

export interface HydraIngestOptions {
  upsert?: boolean;
  collection?: string;
}

export interface HydraFileInput {
  file: Blob;
  filename: string;
  id?: string;
  title?: string;
  relations?: string[];
  metadata?: Record<string, JsonValue>;
  additionalMetadata?: Record<string, JsonValue>;
}

export interface HydraIngestResult {
  results?: Array<{
    id?: string;
    status?: string;
    error?: unknown;
    [key: string]: unknown;
  }>;
  batches?: number;
  [key: string]: unknown;
}

export interface HydraStatusData {
  statuses?: Array<{
    id?: string;
    status?: string;
    indexing_status?: string;
    success?: boolean;
    error_code?: string;
    error_message?: string;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface HydraProvider {
  id?: string;
  provider?: string;
  name?: string;
  available?: boolean;
  availability?: string;
  status?: string;
  maturity?: string;
  category?: string;
  sync_engine?: string;
  indexed_object_types?: unknown[];
  [key: string]: unknown;
}

export interface HydraConnector {
  id?: string;
  connector_id?: string;
  provider?: string;
  database?: string;
  collection?: string;
  status?: string;
  sync_status?: string;
  sync_engine?: string;
  last_attempted_sync_at?: string;
  last_successful_sync_at?: string;
  last_error?: string;
  [key: string]: unknown;
}

export interface HydraConnectorResource {
  connector_id?: string;
  resource_id?: string;
  resource_type?: string;
  display_name?: string;
  status?: string;
  provider_cursor?: string;
  database_override?: string;
  collection_override?: string;
  metadata?: Record<string, unknown>;
  additional_metadata?: Record<string, unknown>;
  provider_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HydraContextSource {
  id?: string;
  source_id?: string;
  title?: string;
  type?: string;
  url?: string;
  metadata?: Record<string, unknown>;
  additional_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HydraContextListOptions {
  collection?: string;
  ids?: string[];
  page?: number;
  pageSize?: number;
  includeFields?: string[];
  filters?: Record<string, unknown>;
}

export interface HydraContextListData {
  sources: HydraContextSource[];
  total: number;
  pagination?: {
    page?: number;
    page_size?: number;
    total?: number;
    total_pages?: number;
    has_next?: boolean;
    has_previous?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type HydraEvidenceQuarantineReason =
  | "missing-source-identity"
  | "missing-stable-citation"
  | "source-identity-conflict";

export interface HydraEvidenceQuarantineItem {
  nativeId?: string;
  reason: HydraEvidenceQuarantineReason;
}

export interface HydraEvidenceNormalizationResult {
  evidence: EvidenceMatch[];
  quarantined: HydraEvidenceQuarantineItem[];
}

export class HydraDBRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "HydraDBRequestError";
    this.status = status;
    this.code = code;
  }
}

export class HydraDBConfigurationError extends HydraDBRequestError {
  constructor() {
    super("HydraDB live retrieval is not configured.", 503, "HYDRA_NOT_CONFIGURED");
    this.name = "HydraDBConfigurationError";
  }
}

function runtimeEnvironment(): RuntimeEnvironment {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: RuntimeEnvironment };
  };
  return runtime.process?.env ?? {};
}

function assertServerRuntime(): void {
  if (typeof window !== "undefined") {
    throw new Error("HydraDB credentials and REST calls are server-only.");
  }
}

/** Checks only presence; it never returns or logs secret values. */
export function isHydraConfigured(): boolean {
  if (typeof window !== "undefined") return false;
  const env = runtimeEnvironment();
  return Boolean(
    env.HYDRADB_API_KEY?.trim() &&
      env.HYDRADB_DATABASE?.trim() &&
      env.HYDRADB_COLLECTION?.trim()
  );
}

function resolveConfig(options: HydraDBClientOptions = {}): ResolvedHydraConfig {
  assertServerRuntime();
  const env = runtimeEnvironment();
  const apiKey = options.apiKey?.trim() || env.HYDRADB_API_KEY?.trim();
  const database = options.database?.trim() || env.HYDRADB_DATABASE?.trim();
  const collection = options.collection?.trim() || env.HYDRADB_COLLECTION?.trim();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const missing = [
    !apiKey && "HYDRADB_API_KEY",
    !database && "HYDRADB_DATABASE",
    !collection && "HYDRADB_COLLECTION",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new HydraDBConfigurationError();
  }
  if (!fetchImpl) throw new Error("This server runtime does not provide fetch().");

  return {
    apiKey: apiKey as string,
    database: database as string,
    collection: collection as string,
    baseUrl: (
      options.baseUrl?.trim() ||
      env.HYDRADB_BASE_URL?.trim() ||
      DEFAULT_BASE_URL
    ).replace(/\/+$/, ""),
    fetchImpl,
  };
}

function errorMessage(error: HydraEnvelope<unknown>["error"], fallback: string): string {
  if (typeof error === "string") return error;
  return error?.message ?? fallback;
}

async function parseResponseData<T>(response: Response): Promise<T> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new HydraDBRequestError(
      `HydraDB returned a non-JSON response (${response.status}).`,
      response.status
    );
  }

  const objectPayload =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : undefined;
  const envelopeError = objectPayload?.error as HydraEnvelope<unknown>["error"];
  const envelopeSuccess = objectPayload?.success;
  const detailError = asRecord(objectPayload?.detail);

  if (!response.ok || envelopeSuccess === false) {
    const envelopeCode =
      typeof envelopeError === "object" && envelopeError !== null
        ? envelopeError.code
        : undefined;
    const detailCode = firstString(detailError?.error_code, detailError?.code);
    const detailMessage = firstString(detailError?.message);
    throw new HydraDBRequestError(
      errorMessage(
        envelopeError,
        detailMessage ?? `HydraDB request failed (${response.status}).`
      ),
      response.status,
      envelopeCode ?? detailCode
    );
  }

  // Query/context APIs use the v2 envelope. Connector control-plane handlers
  // currently document several successful responses as direct objects, so the
  // read client deliberately accepts both successful wire shapes.
  if (objectPayload && "success" in objectPayload) {
    if (envelopeSuccess !== true || !("data" in objectPayload)) {
      throw new HydraDBRequestError(
        "HydraDB returned a malformed v2 response envelope.",
        response.status
      );
    }
    return objectPayload.data as T;
  }
  return payload as T;
}

async function requestHydraData<T>(
  resolved: ResolvedHydraConfig,
  path: string,
  init: RequestInit,
  retryTransient = false
): Promise<T> {
  const attempts = retryTransient ? 2 : 1;
  let response: Response | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    response = await resolved.fetchImpl(`${resolved.baseUrl}${path}`, init);
    if ((response.status === 429 || response.status === 503) && attempt + 1 < attempts) {
      continue;
    }
    return parseResponseData<T>(response);
  }
  // The loop always returns on its final attempt; this guards future changes.
  throw new HydraDBRequestError("HydraDB request failed before a response was read.", 500);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function requiredArrayFromPayload<T>(
  payload: unknown,
  keys: string[],
  label: string
): T[] {
  if (Array.isArray(payload)) return payload as T[];
  const object = asRecord(payload);
  if (!object) {
    throw new HydraDBRequestError(`HydraDB returned malformed ${label}.`, 502);
  }
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key)) {
      if (Array.isArray(object[key])) return object[key] as T[];
      throw new HydraDBRequestError(`HydraDB returned malformed ${label}.`, 502);
    }
  }
  throw new HydraDBRequestError(`HydraDB returned malformed ${label}.`, 502);
}

function jsonHeaders(apiKey: string): HeadersInit {
  return {
    Authorization: `Bearer ${apiKey}`,
    "API-Version": API_VERSION,
    "Content-Type": "application/json",
  };
}

function multipartHeaders(apiKey: string): HeadersInit {
  // fetch sets the multipart boundary. Setting Content-Type here would corrupt it.
  return {
    Authorization: `Bearer ${apiKey}`,
    "API-Version": API_VERSION,
  };
}

export function evidenceToAppKnowledge(
  record: EvidenceRecord,
  database?: string,
  collection?: string
): HydraAppKnowledgeItem {
  return {
    id: record.id,
    ...(database ? { database } : {}),
    ...(collection ? { collection } : {}),
    title: record.title,
    type: record.source,
    url: record.url,
    timestamp: record.occurredAt,
    content: {
      text: `${record.summary}\n\n${record.content}`,
    },
    additional_metadata: {
      fixture_id: record.id,
      source: record.source,
      app_kind: record.kind,
      author: record.author,
      indexed_at: record.indexedAt,
      freshness: record.freshness,
      confidence: record.confidence,
      entities: record.entities,
      tags: record.tags,
      ...record.metadata,
    },
    relations: { ids: [...record.relatedIds] },
  };
}

export interface HydraDBClient {
  fullRecall(query: string, options?: HydraRecallOptions): Promise<HydraQueryData>;
  getProviderCatalog(providerId?: string): Promise<HydraProvider[]>;
  listConnectors(provider?: string): Promise<HydraConnector[]>;
  getConnector(id: string): Promise<HydraConnector>;
  listConnectorResources(id: string): Promise<HydraConnectorResource[]>;
  listContext(options?: HydraContextListOptions): Promise<HydraContextListData>;
  ingestAppKnowledge(
    items: HydraAppKnowledgeItem | HydraAppKnowledgeItem[],
    options?: HydraIngestOptions
  ): Promise<HydraIngestResult>;
  ingestFile(input: HydraFileInput, options?: HydraIngestOptions): Promise<HydraIngestResult>;
  ingestFixtureCorpus(
    records?: EvidenceRecord[],
    options?: HydraIngestOptions
  ): Promise<HydraIngestResult>;
  getContextStatus(ids: string[], collection?: string): Promise<HydraStatusData>;
}

export function createHydraDBClient(options: HydraDBClientOptions = {}): HydraDBClient {
  // Resolve lazily so importing this module into a server route is harmless even
  // when the optional HydraDB integration has not been configured.
  const config = () => resolveConfig(options);

  return {
    async fullRecall(query: string, recallOptions: HydraRecallOptions = {}) {
      const resolved = config();
      const mode = recallOptions.mode ?? "thinking";
      const body = {
        database: resolved.database,
        collections: recallOptions.collections ?? [resolved.collection],
        query,
        type: "all",
        query_by: "hybrid",
        mode,
        query_apps: true,
        graph_context: recallOptions.graphContext ?? true,
        ...(mode === "thinking" ? { query_forceful_relations: true } : {}),
        max_results: Math.max(1, Math.min(50, recallOptions.maxResults ?? 12)),
        alpha: recallOptions.alpha ?? "auto",
        recency_bias: recallOptions.recencyBias ?? 0.6,
        ...(recallOptions.metadataFilters
          ? { metadata_filters: recallOptions.metadataFilters }
          : {}),
        ...(recallOptions.additionalContext
          ? { additional_context: recallOptions.additionalContext }
          : {}),
      };
      const data = await requestHydraData<HydraQueryData>(resolved, "/query", {
        method: "POST",
        headers: jsonHeaders(resolved.apiKey),
        body: JSON.stringify(body),
      }, true);
      const queryObject = asRecord(data);
      if (!queryObject || !Array.isArray(queryObject.chunks)) {
        throw new HydraDBRequestError("HydraDB returned malformed query chunks.", 502);
      }
      if (queryObject.sources !== undefined && !Array.isArray(queryObject.sources)) {
        throw new HydraDBRequestError("HydraDB returned malformed query sources.", 502);
      }
      return data;
    },

    async getProviderCatalog(providerId?: string) {
      const resolved = config();
      const params = new URLSearchParams();
      if (providerId?.trim()) params.set("id", providerId.trim());
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      const payload = await requestHydraData<unknown>(
        resolved,
        `/connectors/providers${suffix}`,
        { method: "GET", headers: multipartHeaders(resolved.apiKey) },
        true
      );
      if (Array.isArray(payload)) return payload as HydraProvider[];
      const object = asRecord(payload);
      for (const key of ["providers", "connectors", "items"]) {
        if (object && Object.prototype.hasOwnProperty.call(object, key)) {
          return requiredArrayFromPayload<HydraProvider>(payload, [key], "provider catalog");
        }
      }
      const single = asRecord(object?.provider) ?? object;
      if (providerId && single && firstString(single.id, single.provider, single.name)) {
        return [single as HydraProvider];
      }
      const mapped = object
        ? Object.entries(object)
            .filter(([, value]) => Boolean(asRecord(value)))
            .map(([id, value]) => ({ id, ...(value as Record<string, unknown>) }))
        : [];
      if (mapped.length > 0 && mapped.length === Object.keys(object ?? {}).length) {
        return mapped as HydraProvider[];
      }
      throw new HydraDBRequestError("HydraDB returned malformed provider catalog.", 502);
    },

    async listConnectors(provider?: string) {
      const resolved = config();
      const params = new URLSearchParams();
      if (provider?.trim()) params.set("provider", provider.trim());
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      const payload = await requestHydraData<unknown>(
        resolved,
        `/connectors${suffix}`,
        { method: "GET", headers: multipartHeaders(resolved.apiKey) },
        true
      );
      return requiredArrayFromPayload<HydraConnector>(
        payload,
        ["connectors", "items"],
        "connector list"
      );
    },

    async getConnector(id: string) {
      const resolved = config();
      const connectorId = id.trim();
      if (!connectorId) throw new Error("A connector ID is required.");
      const payload = await requestHydraData<unknown>(
        resolved,
        `/connectors/${encodeURIComponent(connectorId)}`,
        { method: "GET", headers: multipartHeaders(resolved.apiKey) },
        true
      );
      const object = asRecord(payload);
      const connector = asRecord(object?.connector) ?? object;
      if (!connector) {
        throw new HydraDBRequestError("HydraDB returned an empty connector response.", 502);
      }
      return connector as HydraConnector;
    },

    async listConnectorResources(id: string) {
      const resolved = config();
      const connectorId = id.trim();
      if (!connectorId) throw new Error("A connector ID is required.");
      const payload = await requestHydraData<unknown>(
        resolved,
        `/connectors/${encodeURIComponent(connectorId)}/resources`,
        { method: "GET", headers: multipartHeaders(resolved.apiKey) },
        true
      );
      return requiredArrayFromPayload<HydraConnectorResource>(
        payload,
        ["resources", "items"],
        "connector resources"
      );
    },

    async listContext(listOptions: HydraContextListOptions = {}) {
      const resolved = config();
      const payload = await requestHydraData<unknown>(resolved, "/context/list", {
        method: "POST",
        headers: jsonHeaders(resolved.apiKey),
        body: JSON.stringify({
          database: resolved.database,
          collection: listOptions.collection ?? resolved.collection,
          type: "knowledge",
          page: Math.max(1, listOptions.page ?? 1),
          page_size: Math.max(1, Math.min(100, listOptions.pageSize ?? 100)),
          ...(listOptions.ids?.length ? { ids: listOptions.ids } : {}),
          ...(listOptions.includeFields?.length
            ? { include_fields: listOptions.includeFields }
            : {}),
          ...(listOptions.filters ? { filters: listOptions.filters } : {}),
        }),
      }, true);
      const outer = asRecord(payload);
      if (!outer || (outer.inner !== undefined && !asRecord(outer.inner))) {
        throw new HydraDBRequestError("HydraDB returned malformed context list.", 502);
      }
      const inner = asRecord(outer.inner) ?? outer;
      const sources = requiredArrayFromPayload<HydraContextSource>(
        inner,
        ["sources", "items"],
        "context sources"
      );
      const pagination = asRecord(inner.pagination) as HydraContextListData["pagination"];
      const totalValue = Number(inner.total ?? pagination?.total ?? sources.length);
      return {
        ...inner,
        sources,
        total: Number.isFinite(totalValue) ? totalValue : sources.length,
        ...(pagination ? { pagination } : {}),
      };
    },

    async ingestAppKnowledge(
      items: HydraAppKnowledgeItem | HydraAppKnowledgeItem[],
      ingestOptions: HydraIngestOptions = {}
    ) {
      const resolved = config();
      const form = new FormData();
      form.set("type", "knowledge");
      form.set("database", resolved.database);
      form.set("collection", ingestOptions.collection ?? resolved.collection);
      form.set("upsert", String(ingestOptions.upsert ?? true));
      form.set("app_knowledge", JSON.stringify(Array.isArray(items) ? items : [items]));
      return requestHydraData<HydraIngestResult>(resolved, "/context/ingest", {
        method: "POST",
        headers: multipartHeaders(resolved.apiKey),
        body: form,
      });
    },

    async ingestFile(input: HydraFileInput, ingestOptions: HydraIngestOptions = {}) {
      const resolved = config();
      const form = new FormData();
      form.set("type", "knowledge");
      form.set("database", resolved.database);
      form.set("collection", ingestOptions.collection ?? resolved.collection);
      form.set("upsert", String(ingestOptions.upsert ?? true));
      form.append("documents", input.file, input.filename);
      form.set(
        "document_metadata",
        JSON.stringify([
          {
            // v2 accepts per-file metadata only inside document_metadata. Keep
            // provenance markers flat so context listing/readiness can inspect
            // them after HydraDB indexes the document.
            ...(input.metadata ?? {}),
            ...(input.additionalMetadata ?? {}),
            ...(input.id ? { id: input.id } : {}),
            ...(input.title ? { title: input.title } : {}),
            ...(input.relations?.length ? { relations: { ids: input.relations } } : {}),
          },
        ])
      );
      return requestHydraData<HydraIngestResult>(resolved, "/context/ingest", {
        method: "POST",
        headers: multipartHeaders(resolved.apiKey),
        body: form,
      });
    },

    async ingestFixtureCorpus(
      records: EvidenceRecord[] = FIXTURE_RECORDS,
      ingestOptions: HydraIngestOptions = {}
    ) {
      const resolved = config();
      const collection = ingestOptions.collection ?? resolved.collection;
      const items = records.map((record) =>
        evidenceToAppKnowledge(record, resolved.database, collection)
      );
      const results: NonNullable<HydraIngestResult["results"]> = [];
      let batches = 0;
      // HydraDB v2 accepts at most 20 app sources per ingestion request.
      for (let index = 0; index < items.length; index += 20) {
        const batch = items.slice(index, index + 20);
        const response = await this.ingestAppKnowledge(batch, {
          ...ingestOptions,
          collection,
        });
        results.push(...(response.results ?? []));
        batches += 1;
      }
      return { results, batches };
    },

    async getContextStatus(ids: string[], collection?: string) {
      const resolved = config();
      const params = new URLSearchParams({
        database: resolved.database,
        collection: collection ?? resolved.collection,
      });
      ids.forEach((id) => params.append("ids", id));
      const data = await requestHydraData<HydraStatusData>(
        resolved,
        `/context/status?${params.toString()}`,
        { method: "GET", headers: multipartHeaders(resolved.apiKey) },
        true
      );
      if (!asRecord(data) || !Array.isArray(data.statuses)) {
        throw new HydraDBRequestError("HydraDB returned malformed context statuses.", 502);
      }
      return data;
    },
  };
}

export function fullRecall(
  query: string,
  options?: HydraRecallOptions
): Promise<HydraQueryData> {
  return createHydraDBClient().fullRecall(query, options);
}

export function ingestAppKnowledge(
  items: HydraAppKnowledgeItem | HydraAppKnowledgeItem[],
  options?: HydraIngestOptions
): Promise<HydraIngestResult> {
  return createHydraDBClient().ingestAppKnowledge(items, options);
}

export function ingestFile(
  input: HydraFileInput,
  options?: HydraIngestOptions
): Promise<HydraIngestResult> {
  return createHydraDBClient().ingestFile(input, options);
}

function firstString(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string => typeof value === "string" && value.trim().length > 0
  )?.trim();
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (value && typeof value === "object" && "ids" in value) {
    return stringArray((value as { ids?: unknown }).ids);
  }
  return [];
}

function isoTimestamp(value: unknown): string {
  if (typeof value === "string") {
    const numeric = Number(value);
    if (value.trim() && Number.isFinite(numeric)) return isoTimestamp(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value > 10_000_000_000 ? value : value * 1000;
    const date = new Date(milliseconds);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return "1970-01-01T00:00:00.000Z";
}

function normalizeHydraSource(...values: unknown[]): EvidenceSource | undefined {
  const provider = values
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (provider.includes("slack")) return "slack";
  if (provider.includes("github") || /\bgit\b/.test(provider)) return "github";
  if (provider.includes("linear")) return "linear";
  if (provider.includes("posthog") || provider.includes("product analytics")) {
    return "posthog";
  }
  if (
    provider.includes("document") ||
    provider.includes("file") ||
    provider.includes("markdown") ||
    provider.includes("pdf") ||
    provider.includes("knowledge")
  ) {
    return "document";
  }
  return undefined;
}

const CANONICAL_MARKER_PATTERN =
  /(?:fixture[_\s-]?id|source[_\s-]?record[_\s-]?id)\s*["'`\]]*\s*[:=]\s*["'`\[]*([a-z0-9][a-z0-9._:-]{2,})/giu;

/**
 * Finds a seeded canonical ID without treating unrelated relation IDs as the
 * identity of the current source. Exact IDs and explicit fixture/source record
 * markers are accepted from metadata, titles, chunks, or source text.
 */
export function extractHydraCanonicalId(...values: unknown[]): string | undefined {
  const visit = (value: unknown, depth = 0): string | undefined => {
    if (depth > 5 || value === null || value === undefined) return undefined;
    if (typeof value === "string") {
      const exact = value.trim();
      if (FIXTURE_BY_ID.has(exact)) return exact;
      CANONICAL_MARKER_PATTERN.lastIndex = 0;
      for (const match of value.matchAll(CANONICAL_MARKER_PATTERN)) {
        const candidate = match[1]?.replace(/["'`\],;}]+$/u, "");
        if (candidate && FIXTURE_BY_ID.has(candidate)) return candidate;
      }
      return undefined;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const candidate = visit(item, depth + 1);
        if (candidate) return candidate;
      }
      return undefined;
    }
    const object = asRecord(value);
    if (!object) return undefined;
    const markerKeys = [
      "fixture_id",
      "fixtureId",
      "source_record_id",
      "sourceRecordId",
    ];
    for (const key of markerKeys) {
      const candidate = visit(object[key], depth + 1);
      if (candidate) return candidate;
    }
    const textualKeys = [
      "title",
      "name",
      "subject",
      "content",
      "chunk_content",
      "text",
      "body",
      "description",
      "metadata",
      "additional_metadata",
    ];
    for (const key of textualKeys) {
      const candidate = visit(object[key], depth + 1);
      if (candidate) return candidate;
    }
    return undefined;
  };

  for (const value of values) {
    const candidate = visit(value);
    if (candidate) return candidate;
  }
  return undefined;
}

interface ProviderFields {
  title?: string;
  content?: string;
  author?: string;
  occurredAt?: string;
  url?: string;
  kind?: string;
}

interface ProviderNormalizationContext {
  chunk: HydraChunk;
  source?: HydraSource;
  metadata: Record<string, unknown>;
}

type ProviderNormalizer = (context: ProviderNormalizationContext) => ProviderFields;

function nestedString(value: unknown, ...keys: string[]): string | undefined {
  let current: unknown = value;
  for (const key of keys) current = asRecord(current)?.[key];
  return firstString(current);
}

const PROVIDER_NORMALIZERS: Record<EvidenceSource, ProviderNormalizer> = {
  slack: ({ chunk, source, metadata }) => ({
    title: firstString(
      chunk.title,
      metadata.title,
      metadata.channel_name,
      source?.title
    ),
    content: firstString(chunk.chunk_content, chunk.content, chunk.text, metadata.text),
    author: firstString(metadata.author_name, metadata.user_name, metadata.author),
    occurredAt: isoTimestamp(
      chunk.timestamp ?? metadata.timestamp ?? metadata.ts ?? source?.timestamp
    ),
    url: firstString(chunk.url, metadata.permalink, metadata.url, source?.url),
    kind: firstString(chunk.kind, metadata.app_kind, metadata.kind, source?.app_kind, "message"),
  }),
  github: ({ chunk, source, metadata }) => ({
    title: firstString(chunk.title, metadata.title, metadata.name, source?.title),
    content: firstString(
      chunk.chunk_content,
      chunk.content,
      chunk.text,
      metadata.body,
      metadata.description
    ),
    author: firstString(
      metadata.author_name,
      nestedString(metadata.author, "login"),
      nestedString(metadata.user, "login"),
      metadata.author
    ),
    occurredAt: isoTimestamp(
      chunk.timestamp ??
        metadata.merged_at ??
        metadata.created_at ??
        metadata.updated_at ??
        source?.timestamp
    ),
    url: firstString(chunk.url, metadata.html_url, metadata.web_url, metadata.url, source?.url),
    kind: firstString(
      chunk.kind,
      metadata.app_kind,
      metadata.kind,
      source?.app_kind,
      metadata.type
    ),
  }),
  linear: ({ chunk, source, metadata }) => ({
    title: firstString(chunk.title, metadata.title, metadata.identifier, source?.title),
    content: firstString(
      chunk.chunk_content,
      chunk.content,
      chunk.text,
      metadata.description,
      metadata.body
    ),
    author: firstString(
      metadata.author_name,
      nestedString(metadata.creator, "name"),
      nestedString(metadata.assignee, "name"),
      metadata.author
    ),
    occurredAt: isoTimestamp(
      chunk.timestamp ??
        metadata.createdAt ??
        metadata.created_at ??
        metadata.updated_at ??
        source?.timestamp
    ),
    url: firstString(chunk.url, metadata.url, metadata.web_url, source?.url),
    kind: firstString(
      chunk.kind,
      metadata.app_kind,
      metadata.kind,
      source?.app_kind,
      metadata.type,
      "issue"
    ),
  }),
  posthog: ({ chunk, source, metadata }) => ({
    title: firstString(chunk.title, metadata.title, metadata.name, metadata.event, source?.title),
    content: firstString(
      chunk.chunk_content,
      chunk.content,
      chunk.text,
      metadata.summary,
      metadata.description
    ),
    author: firstString(metadata.author, metadata.created_by, "PostHog aggregate export"),
    occurredAt: isoTimestamp(
      chunk.timestamp ??
        metadata.timestamp ??
        metadata.created_at ??
        metadata.updated_at ??
        source?.timestamp
    ),
    url: firstString(chunk.url, metadata.url, metadata.web_url, source?.url),
    kind: firstString(
      chunk.kind,
      metadata.app_kind,
      metadata.kind,
      source?.app_kind,
      metadata.type,
      "aggregate"
    ),
  }),
  document: ({ chunk, source, metadata }) => ({
    title: firstString(chunk.title, metadata.title, metadata.name, source?.title),
    content: firstString(
      chunk.chunk_content,
      chunk.content,
      chunk.text,
      metadata.markdown,
      metadata.body
    ),
    author: firstString(metadata.author_name, metadata.author),
    occurredAt: isoTimestamp(
      chunk.timestamp ??
        metadata.timestamp ??
        metadata.updated_at ??
        metadata.created_at ??
        source?.timestamp
    ),
    url: firstString(chunk.url, metadata.url, metadata.web_url, source?.url),
    kind: firstString(
      chunk.kind,
      metadata.app_kind,
      metadata.kind,
      source?.app_kind,
      metadata.type,
      "document"
    ),
  }),
};

function normalizeHydraRecord(
  chunk: HydraChunk,
  source: HydraSource | undefined,
  index: number
): { record?: EvidenceRecord; quarantine?: HydraEvidenceQuarantineItem } {
  const metadata = {
    ...(source?.metadata ?? {}),
    ...(source?.additional_metadata ?? {}),
    ...(chunk.metadata ?? {}),
    ...(chunk.additional_metadata ?? {}),
  };
  const provider = firstString(
    source?.app_provider,
    chunk.app_provider,
    metadata.app_provider,
    source?.provider,
    chunk.provider,
    metadata.provider,
    metadata.connector,
    chunk.source_type,
    source?.app_kind,
    metadata.app_kind,
    chunk.source,
    chunk.type,
    source?.type
  );
  const independentSource = normalizeHydraSource(
    source?.app_provider,
    chunk.app_provider,
    metadata.app_provider,
    source?.provider,
    chunk.provider,
    metadata.provider,
    metadata.connector,
    chunk.source_type,
    source?.app_kind,
    metadata.app_kind,
    chunk.source
  );
  const canonicalId = extractHydraCanonicalId(
    metadata,
    chunk.additional_metadata,
    chunk.title,
    chunk.source_title,
    chunk.chunk_content,
    chunk.content,
    chunk.text,
    source,
    chunk.source_id,
    chunk.document_id,
    chunk.id
  );
  const fixture = canonicalId ? FIXTURE_BY_ID.get(canonicalId) : undefined;
  if (!independentSource) {
    const hydraSourceId = firstString(
      source?.id,
      source?.source_id,
      chunk.source_id,
      chunk.document_id,
      chunk.id,
      chunk.chunk_id,
      chunk.chunk_uuid
    );
    return {
      quarantine: {
        ...(hydraSourceId ? { nativeId: hydraSourceId } : {}),
        reason: "missing-source-identity",
      },
    };
  }
  if (fixture && fixture.source !== independentSource) {
    return {
      quarantine: {
        ...(firstString(source?.app_external_id, chunk.source_id, source?.id)
          ? { nativeId: firstString(source?.app_external_id, chunk.source_id, source?.id) }
          : {}),
        reason: "source-identity-conflict",
      },
    };
  }
  const evidenceSource = independentSource;
  const rawProviderSourceId = firstString(
    source?.app_external_id,
    metadata.app_external_id,
    metadata.source_record_id,
    metadata.provider_object_id,
    metadata.external_id,
    chunk.source_id,
    chunk.document_id,
    source?.source_id
  );
  const providerSourceId = rawProviderSourceId === canonicalId ? undefined : rawProviderSourceId;
  const hydraSourceId = firstString(
    source?.id,
    source?.source_id,
    chunk.id,
    chunk.source_id,
    chunk.document_id
  );
  const providerFields = PROVIDER_NORMALIZERS[evidenceSource]({ chunk, source, metadata });
  const genericContent =
    firstString(
      chunk.chunk_content,
      chunk.content,
      chunk.text,
      chunk.body,
      metadata.content,
      metadata.body,
      metadata.text,
      metadata.description
    ) ?? "HydraDB returned this source without a text preview.";
  const content = providerFields.content ?? genericContent;
  const url = firstString(
    providerFields.url,
    chunk.url,
    metadata.url,
    metadata.permalink,
    metadata.web_url,
    source?.url
  );
  const truthfulSourceId =
    providerSourceId ?? (evidenceSource === "document" ? hydraSourceId : undefined);
  if (!truthfulSourceId && !url) {
    return {
      quarantine: {
        ...(hydraSourceId ? { nativeId: hydraSourceId } : {}),
        reason: "missing-stable-citation",
      },
    };
  }
  const stableId = canonicalId ?? truthfulSourceId ?? (url as string);
  const title =
    firstString(
      providerFields.title,
      chunk.title,
      chunk.source_title,
      metadata.title,
      metadata.name,
      metadata.subject,
      source?.title
    ) ?? `${evidenceSource} evidence ${index + 1}`;
  const summary =
    firstString(metadata.summary, metadata.description, source?.description) ??
    `${content.slice(0, 177)}${content.length > 177 ? "…" : ""}`;
  const nativeOccurredAt =
    providerFields.occurredAt &&
    providerFields.occurredAt !== "1970-01-01T00:00:00.000Z"
      ? providerFields.occurredAt
      : isoTimestamp(chunk.source_last_updated_time ?? source?.timestamp);
  const occurredAt = nativeOccurredAt && nativeOccurredAt !== "1970-01-01T00:00:00.000Z"
    ? nativeOccurredAt
    : isoTimestamp(metadata.occurred_at);
  const confidenceValue = Number(metadata.confidence);
  const freshnessValue = firstString(metadata.freshness);
  const freshness =
    freshnessValue === "stale" || freshnessValue === "superseded"
      ? freshnessValue
      : "current";

  const record: EvidenceRecord = {
    id: stableId,
    source: evidenceSource,
    kind:
      firstString(
        providerFields.kind,
        chunk.kind,
        chunk.type,
        metadata.app_kind,
        metadata.kind,
        metadata.type,
        source?.app_kind,
        source?.type
      ) ??
      "hydradb_chunk",
    title,
    summary,
    content,
    author:
      firstString(
        providerFields.author,
        chunk.author,
        metadata.author,
        metadata.author_name,
        metadata.user_name,
        metadata.created_by
      ) ?? provider ?? "HydraDB connector",
    occurredAt,
    indexedAt: isoTimestamp(
      firstString(metadata.indexed_at, metadata.ingested_at, chunk.source_upload_time) ??
        occurredAt
    ),
    url: url ?? "",
    entities: stringArray(chunk.entities ?? metadata.entities),
    tags: stringArray(chunk.tags ?? metadata.tags),
    relatedIds: stringArray(
      chunk.related_ids ?? chunk.relations ?? metadata.related_ids ?? metadata.relations
    ),
    freshness,
    ...(firstString(metadata.superseded_by)
      ? { supersededBy: firstString(metadata.superseded_by) }
      : {}),
    confidence: Number.isFinite(confidenceValue)
      ? Math.max(0, Math.min(1, confidenceValue))
      : 0.78,
    metadata: {
      hydra_native:
        firstString(metadata.ingestion_path) !== "posthog_export_v1" &&
        evidenceSource !== "document",
      hydra_source_id: hydraSourceId ?? truthfulSourceId ?? stableId,
      ...(canonicalId ? { fixture_id: canonicalId } : {}),
      ...(truthfulSourceId ? { native_id: truthfulSourceId } : {}),
      ...(source?.app_external_id ? { app_external_id: source.app_external_id } : {}),
      ...(url ? { native_url: url } : {}),
      ...(providerFields.author ? { native_author: providerFields.author } : {}),
      ...(nativeOccurredAt && nativeOccurredAt !== "1970-01-01T00:00:00.000Z"
        ? { native_occurred_at: nativeOccurredAt }
        : {}),
      ...(provider ? { provider } : {}),
    },
  };
  return { record };
}

export function normalizeHydraEvidence(data: HydraQueryData): HydraEvidenceNormalizationResult {
  const matches = new Map<string, EvidenceMatch>();
  const quarantined: HydraEvidenceQuarantineItem[] = [];
  const sources = new Map<string, HydraSource>();
  for (const source of data.sources ?? []) {
    const directKeys = [source.id, source.source_id, source.app_external_id];
    const chunkKeys = stringArray(source.chunk_ids ?? source.source_chunk_ids ?? source.chunks);
    for (const sourceId of [...directKeys, ...chunkKeys]) {
      if (typeof sourceId === "string" && sourceId.trim()) sources.set(sourceId.trim(), source);
    }
  }
  data.chunks.forEach((chunk, index) => {
    const linkedSource = [
      chunk.source_id,
      chunk.document_id,
      chunk.id,
      chunk.chunk_id,
      chunk.chunk_uuid,
    ]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim())
      .find((value) => sources.has(value));
    const normalized = normalizeHydraRecord(
      chunk,
      linkedSource ? sources.get(linkedSource) : undefined,
      index
    );
    if (normalized.quarantine) {
      quarantined.push(normalized.quarantine);
      return;
    }
    const record = normalized.record;
    if (!record) return;
    const rawScore = chunk.relevancy_score ?? chunk.score ?? Math.max(0.4, 0.9 - index * 0.04);
    const score = Math.max(0, Math.min(1, Number(rawScore)));
    const current = matches.get(record.id);
    if (!current || score > current.score) {
      matches.set(record.id, {
        record,
        score: Math.round(score * 1000) / 1000,
        matchedTerms: [],
        reason: "Returned by HydraDB v2 hybrid recall",
      });
    }
  });
  return {
    evidence: [...matches.values()].sort(
      (a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id)
    ),
    quarantined,
  };
}

export function mapHydraEvidence(data: HydraQueryData): EvidenceMatch[] {
  return normalizeHydraEvidence(data).evidence;
}

function hydraTrace(
  question: string,
  mode: RetrievalMode,
  data: HydraQueryData,
  latencyMs: number,
  id: string
): RetrievalTrace {
  const ids = mapHydraEvidence(data).map((match) => match.record.id);
  return {
    id,
    label: `HydraDB ${mode} hybrid recall`,
    query: question,
    mode,
    latencyMs,
    confidence: ids.length > 0 ? Math.min(0.95, 0.55 + ids.length * 0.06) : 0.2,
    resultIds: ids,
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(items[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

function mergeHydraEvidence(
  target: Map<string, EvidenceMatch>,
  evidence: EvidenceMatch[]
): void {
  for (const match of evidence) {
    const current = target.get(match.record.id);
    if (!current || match.score > current.score) target.set(match.record.id, match);
  }
}

function withLiveTiming(result: InvestigationResult, startedAt: number): InvestigationResult {
  const retrievalLatencyMs = result.trace.reduce((sum, step) => sum + step.latencyMs, 0);
  return {
    ...result,
    metrics: {
      ...result.metrics,
      retrievalLatencyMs,
      wallClockMs: Math.max(1, Date.now() - startedAt),
    },
  };
}

/**
 * Live-server retrieval only. Fixture fallback is an explicit route-level
 * policy and must never be hidden inside the HydraDB client.
 */
export async function investigateWithHydra(
  question: string,
  strategy: RetrievalStrategy = "adaptive",
  injectedClient?: HydraDBClient
): Promise<InvestigationResult> {
  if (!injectedClient && !isHydraConfigured()) {
    throw new HydraDBConfigurationError();
  }
  const investigationStartedAt = Date.now();
  const client = injectedClient ?? createHydraDBClient();

  const run = async (query: string, mode: RetrievalMode, id: string) => {
    const startedAt = Date.now();
    const data = await client.fullRecall(query, { mode });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      data,
      evidence: mapHydraEvidence(data),
      trace: hydraTrace(query, mode, data, latencyMs, id),
    };
  };

  const hops = planInvestigation(question);
  if (strategy === "fast") {
    const live = await run(question, "fast", "hydra-fast-1");
    return withLiveTiming(
      composeInvestigationResult(question, "fast", live.evidence, [live.trace]),
      investigationStartedAt
    );
  }

  if (strategy === "thinking") {
    const hopResults = await mapWithConcurrency(hops, 3, async (hop) => {
      const live = await run(hop.query, "thinking", `hydra-thinking-${hop.id}`);
      return { ...live, trace: { ...live.trace, label: hop.label } };
    });
    const combined = new Map<string, EvidenceMatch>();
    hopResults.forEach((hop) => mergeHydraEvidence(combined, hop.evidence));
    return withLiveTiming(
      composeInvestigationResult(
        question,
        "thinking",
        [...combined.values()],
        hopResults.map((hop) => hop.trace)
      ),
      investigationStartedAt
    );
  }

  const combined = new Map<string, EvidenceMatch>();
  const fastHops = await mapWithConcurrency(hops, 3, async (hop) => {
    const fast = await run(hop.query, "fast", `hydra-fast-${hop.id}`);
    const decision = assessHopEvidenceSufficiency(hop, fast.evidence);
    return { hop, fast, decision };
  });
  fastHops.forEach(({ fast }) => mergeHydraEvidence(combined, fast.evidence));

  const weakHops = fastHops.filter(({ decision }) => !decision.sufficient);
  const thinkingHops = await mapWithConcurrency(weakHops, 3, async ({ hop }) => ({
    hopId: hop.id,
    thinking: await run(hop.query, "thinking", `hydra-thinking-${hop.id}`),
  }));
  const thinkingByHop = new Map(thinkingHops.map((item) => [item.hopId, item.thinking]));
  thinkingHops.forEach(({ thinking }) => mergeHydraEvidence(combined, thinking.evidence));

  const trace: RetrievalTrace[] = [];
  for (const { hop, fast, decision } of fastHops) {
    trace.push({
      ...fast.trace,
      label: `${hop.label} · HydraDB fast probe`,
      ...(decision.sufficient ? {} : { escalationReason: decision.reason }),
    });
    const thinking = thinkingByHop.get(hop.id);
    if (thinking) trace.push({ ...thinking.trace, label: hop.label });
  }
  return withLiveTiming(
    composeInvestigationResult(
      question,
      "adaptive",
      [...combined.values()],
      trace
    ),
    investigationStartedAt
  );
}
