import { describe, expect, it } from "vitest";

import {
  buildHydraReadiness,
  REQUIRED_CANONICAL_EVIDENCE_IDS,
} from "../src/lib/hydra-readiness";
import { HydraDBRequestError } from "../src/lib/hydradb";
import type {
  HydraConnector,
  HydraDBClient,
  HydraQueryData,
  HydraStatusData,
} from "../src/lib/hydradb";

const READY_ENVIRONMENT = {
  HYDRADB_API_KEY: "test-only-key",
  HYDRADB_DATABASE: "driftline",
  HYDRADB_COLLECTION: "connector-live",
  DRIFTLINE_ENABLE_LIVE: "true",
  DRIFTLINE_ENABLE_LIVE_BENCHMARK: "true",
};

const READY_CONNECTORS: HydraConnector[] = ["slack", "github", "linear"].map(
  (provider) => ({
    connector_id: `conn-${provider}`,
    provider,
    database: "driftline",
    collection: "connector-live",
    status: "completed",
    sync_status: "idle",
    last_successful_sync_at: "2026-08-01T16:00:00Z",
  })
);

function readinessClient(options: {
  ids?: string[];
  connectors?: HydraConnector[];
  statuses?: HydraStatusData["statuses"];
  providerCatalogIncludesPosthog?: boolean;
  posthogObjectTypes?: unknown[];
  posthogDetailObjectTypes?: unknown[];
  posthogDetailError?: unknown;
  posthogPath?: string | null;
  searchableIds?: string[];
  smokeError?: unknown;
  duplicateId?: string;
  misScopedId?: string;
  wrongSeedId?: string;
  wrongPathId?: string;
  providerRequests?: Array<string | undefined>;
  resourceErrorProvider?: string;
} = {}): HydraDBClient {
  const ids = options.ids ?? [...REQUIRED_CANONICAL_EVIDENCE_IDS];
  const searchableIds = options.searchableIds ?? ids;
  const documentIds = REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) => id.startsWith("document-"));
  return {
    async fullRecall(query) {
      if (options.smokeError) throw options.smokeError;
      const requested = searchableIds.filter((id) => query.includes(id));
      return {
        chunks: requested.map((id) => {
          const provider = id.startsWith("document-") ? "file" : id.split("-")[0];
          return {
            id: `smoke-${id}`,
            source_type: provider,
            chunk_content: `fixture_id=${id}`,
            url: `https://${provider}.example.test/evidence/${id}`,
            additional_metadata: {
              fixture_id: id,
              ...(provider === "file" ? {} : { app_provider: provider }),
              source_record_id: `provider-${id}`,
              ...(provider === "posthog" ? { ingestion_path: "posthog_export_v1" } : {}),
            },
          };
        }),
      };
    },
    async getProviderCatalog(providerId) {
      options.providerRequests?.push(providerId);
      if (providerId === "posthog" && options.posthogDetailError) {
        throw options.posthogDetailError;
      }
      const catalog = ["slack", "github", "linear", ...(options.providerCatalogIncludesPosthog ? ["posthog"] : [])].map(
        (provider) => ({
          id: provider,
          available: true,
          indexed_object_types:
            provider === "posthog" ? options.posthogObjectTypes ?? ["event"] : ["record"],
        })
      );
      if (!providerId) return catalog;
      return catalog
        .filter((provider) => provider.id === providerId)
        .map((provider) =>
          provider.id === "posthog" && options.posthogDetailObjectTypes
            ? { ...provider, indexed_object_types: options.posthogDetailObjectTypes }
            : provider
        );
    },
    async listConnectors() {
      return options.connectors ?? READY_CONNECTORS;
    },
    async getConnector(id) {
      return (options.connectors ?? READY_CONNECTORS).find(
        (connector) => connector.connector_id === id
      ) ?? { connector_id: id };
    },
    async listConnectorResources(id) {
      if (id === `conn-${options.resourceErrorProvider}`) {
        throw new HydraDBRequestError("provider token leaked in raw upstream error", 503);
      }
      return [
        {
          connector_id: id,
          resource_id: `resource-${id}`,
          status: "completed",
          provider_cursor: "cursor-1",
        },
      ];
    },
    async listContext() {
      const sources = ids.map((id) => {
        const ingestionPath = id.startsWith("document-")
          ? "document_upload_v1"
          : id.startsWith("posthog-")
            ? options.posthogPath === null
              ? undefined
              : options.posthogPath ?? "posthog_export_v1"
            : undefined;
        return {
          id: `native-${id}`,
          database: id === options.misScopedId ? "other-database" : "driftline",
          collection: "connector-live",
          title: `[fixture_id=${id}] seeded evidence`,
          additional_metadata: {
            fixture_id: id,
            seed_id: id === options.wrongSeedId ? "wrong-seed" : "driftline-inc-482-v1",
            ...(ingestionPath
              ? {
                  ingestion_path:
                    id === options.wrongPathId ? "incorrect_ingestion_path" : ingestionPath,
                }
              : {}),
          },
        };
      });
      if (options.duplicateId) {
        const duplicate = sources.find((source) => source.additional_metadata.fixture_id === options.duplicateId);
        if (duplicate) sources.push({ ...duplicate, id: `${duplicate.id}-duplicate` });
      }
      return {
        sources,
        total: sources.length,
        pagination: { has_next: false },
      };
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
      return {
        statuses:
          options.statuses ??
          documentIds.map((id) => ({
            id,
            indexing_status: "completed",
            success: true,
          })),
      };
    },
  };
}

describe("HydraDB readiness", () => {
  it("returns a sanitized not-configured state without making reads", async () => {
    let called = false;
    const client = readinessClient();
    const wrapped = new Proxy(client, {
      get(target, key, receiver) {
        if (typeof key === "string" && key.startsWith("list")) called = true;
        return Reflect.get(target, key, receiver);
      },
    });

    const readiness = await buildHydraReadiness({ environment: {} });
    expect(readiness).toMatchObject({
      configured: false,
      authenticated: false,
      liveEnabled: false,
      benchmarkEnabled: false,
      demoReady: false,
      errorCode: "HYDRA_NOT_CONFIGURED",
    });
    expect(called).toBe(false);
    expect(wrapped).toBeDefined();
    expect(JSON.stringify(readiness)).not.toContain("API_KEY");
  });

  it("marks the demo ready with three native sources and an honest PostHog export", async () => {
    const providerRequests: Array<string | undefined> = [];
    const readiness = await buildHydraReadiness({
      client: readinessClient({ providerRequests }),
      environment: READY_ENVIRONMENT,
      now: new Date("2026-08-01T17:00:00Z"),
    });

    expect(readiness).toMatchObject({
      configured: true,
      authenticated: true,
      liveEnabled: true,
      benchmarkEnabled: true,
      nativeReadyConnectorCount: 3,
      indexedCanonicalEvidenceCount: 18,
      searchableCanonicalEvidenceCount: 18,
      expectedCanonicalEvidenceCount: 18,
      processedDocumentCount: 4,
      expectedDocumentCount: 4,
      smokeQueryCount: 5,
      provenanceIssues: [],
      demoReady: true,
      blockingReasons: [],
      checkedAt: "2026-08-01T17:00:00.000Z",
    });
    expect(readiness.sources.slack).toMatchObject({
      state: "ready",
      ingestionPath: "native",
      native: true,
    });
    expect(readiness.sources.posthog).toMatchObject({
      state: "ready",
      ingestionPath: "export",
      native: false,
      catalogAvailable: false,
      indexedCanonicalEvidence: 5,
      searchableCanonicalEvidence: 5,
    });
    expect(readiness.sources.document).toMatchObject({
      state: "ready",
      ingestionPath: "document",
    });
    expect(JSON.stringify(readiness)).not.toContain("test-only-key");
    expect(providerRequests).toContain("posthog");
  });

  it("blocks readiness when required evidence or document processing is incomplete", async () => {
    const missingId = "document-adr-027";
    const readiness = await buildHydraReadiness({
      client: readinessClient({
        ids: REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) => id !== missingId),
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.demoReady).toBe(false);
    expect(readiness.indexedCanonicalEvidenceCount).toBe(17);
    expect(readiness.processedDocumentCount).toBe(3);
    expect(readiness.sources.document.state).toBe("syncing");
    expect(readiness.blockingReasons.join(" ")).toMatch(/documents|17 of 18/i);
  });

  it("requires every document status to be returned with an explicit completed state", async () => {
    const documentIds = REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) =>
      id.startsWith("document-")
    );
    const successOnly = await buildHydraReadiness({
      client: readinessClient({
        statuses: documentIds.map((id, index) =>
          index === 0
            ? { id, success: true }
            : { id, indexing_status: "completed", success: true }
        ),
      }),
      environment: READY_ENVIRONMENT,
    });
    const missingStatus = await buildHydraReadiness({
      client: readinessClient({
        statuses: documentIds.slice(1).map((id) => ({
          id,
          indexing_status: "complete",
          success: true,
        })),
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(successOnly.processedDocumentCount).toBe(3);
    expect(missingStatus.processedDocumentCount).toBe(3);
    expect(successOnly.demoReady).toBe(false);
    expect(missingStatus.demoReady).toBe(false);
  });

  it("uses the runtime catalog to distinguish PostHog native aggregates from export ingestion", async () => {
    const connectors = [
      ...READY_CONNECTORS,
      {
        connector_id: "conn-posthog",
        provider: "posthog",
        database: "driftline",
        collection: "connector-live",
        status: "completed",
        sync_status: "idle",
      },
    ];
    const unsupportedObjectsOnly = await buildHydraReadiness({
      client: readinessClient({
        connectors,
        providerCatalogIncludesPosthog: true,
        posthogObjectTypes: ["annotations"],
        posthogDetailObjectTypes: ["events", "dashboards", "feature_flags"],
      }),
      environment: READY_ENVIRONMENT,
    });
    const aggregateCapable = await buildHydraReadiness({
      client: readinessClient({
        connectors,
        providerCatalogIncludesPosthog: true,
        posthogObjectTypes: ["events"],
        posthogDetailObjectTypes: [{ name: "annotations" }],
        posthogPath: null,
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(unsupportedObjectsOnly.sources.posthog).toMatchObject({
      ingestionPath: "export",
      native: false,
    });
    expect(unsupportedObjectsOnly.nativeReadyConnectorCount).toBe(3);
    expect(aggregateCapable.sources.posthog).toMatchObject({
      ingestionPath: "native",
      native: true,
      state: "ready",
    });
    expect(aggregateCapable.nativeReadyConnectorCount).toBe(4);
  });

  it("fails PostHog readiness closed when authoritative provider detail is unavailable", async () => {
    const readiness = await buildHydraReadiness({
      client: readinessClient({
        providerCatalogIncludesPosthog: true,
        posthogDetailError: new HydraDBRequestError("temporary catalog failure", 503),
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.sources.posthog).toMatchObject({
      state: "degraded",
      errorCode: "HYDRA_UNAVAILABLE",
    });
    expect(readiness.demoReady).toBe(false);
    expect(readiness.blockingReasons).toContain("One or more evidence sources are degraded.");
  });

  it("does not treat context inventory as searchable when smoke recall misses an ID", async () => {
    const missingId = "slack-root-cause-0954";
    const readiness = await buildHydraReadiness({
      client: readinessClient({
        searchableIds: REQUIRED_CANONICAL_EVIDENCE_IDS.filter((id) => id !== missingId),
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.indexedCanonicalEvidenceCount).toBe(18);
    expect(readiness.searchableCanonicalEvidenceCount).toBe(17);
    expect(readiness.sources.slack.searchableCanonicalEvidence).toBe(1);
    expect(readiness.demoReady).toBe(false);
    expect(readiness.blockingReasons.join(" ")).toMatch(/smoke queries.*17 of 18/i);
  });

  it("fails readiness closed when smoke queries return malformed chunks", async () => {
    const client = readinessClient();
    client.fullRecall = async () =>
      ({ chunks: null } as unknown as HydraQueryData);
    const readiness = await buildHydraReadiness({
      client,
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.indexedCanonicalEvidenceCount).toBe(18);
    expect(readiness.searchableCanonicalEvidenceCount).toBe(0);
    expect(readiness.demoReady).toBe(false);
    expect(readiness.sources.slack).toMatchObject({
      state: "degraded",
      errorCode: "HYDRA_READ_FAILED",
    });
  });

  it("blocks duplicate, mis-scoped, wrong-seed, and wrong-path canonical evidence", async () => {
    const readiness = await buildHydraReadiness({
      client: readinessClient({
        duplicateId: "github-pr-1842",
        misScopedId: "linear-inc-482",
        wrongSeedId: "slack-root-cause-0954",
        wrongPathId: "document-adr-027",
      }),
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.demoReady).toBe(false);
    expect(readiness.provenanceIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DUPLICATE_CANONICAL_ID", canonicalId: "github-pr-1842" }),
        expect.objectContaining({ code: "MISSCOPED_CANONICAL_ID", canonicalId: "linear-inc-482" }),
        expect.objectContaining({ code: "SEED_ID_MISMATCH", canonicalId: "slack-root-cause-0954" }),
        expect.objectContaining({
          code: "INGESTION_PATH_MISMATCH",
          canonicalId: "document-adr-027",
        }),
      ])
    );
    expect(JSON.stringify(readiness.provenanceIssues)).not.toContain("other-database");
  });

  it("redacts connector failures and marks the affected source degraded", async () => {
    const connectors = READY_CONNECTORS.map((connector) =>
      connector.provider === "slack"
        ? { ...connector, last_error: "xoxb-super-secret-provider-token" }
        : connector
    );
    const readiness = await buildHydraReadiness({
      client: readinessClient({ connectors }),
      environment: READY_ENVIRONMENT,
    });

    expect(readiness.sources.slack).toMatchObject({
      state: "degraded",
      errorCode: "CONNECTOR_SYNC_ERROR",
    });
    expect(readiness.demoReady).toBe(false);
    expect(JSON.stringify(readiness)).not.toContain("xoxb-super-secret-provider-token");
  });

  it.each([
    [401, "HYDRA_UNAUTHORIZED"],
    [403, "HYDRA_FORBIDDEN"],
  ])("reports authentication failure %s without returning upstream messages", async (status, code) => {
    const error = new HydraDBRequestError("secret upstream authentication detail", status);
    const client = readinessClient();
    client.getProviderCatalog = async () => {
      throw error;
    };
    client.listConnectors = async () => {
      throw error;
    };
    client.listContext = async () => {
      throw error;
    };

    const readiness = await buildHydraReadiness({
      client,
      environment: READY_ENVIRONMENT,
    });
    expect(readiness).toMatchObject({ authenticated: false, demoReady: false, errorCode: code });
    expect(JSON.stringify(readiness)).not.toContain("secret upstream authentication detail");
  });

  it("requires live mode even when all connector and evidence gates pass", async () => {
    const readiness = await buildHydraReadiness({
      client: readinessClient(),
      environment: { ...READY_ENVIRONMENT, DRIFTLINE_ENABLE_LIVE: "false" },
    });
    expect(readiness.demoReady).toBe(false);
    expect(readiness.blockingReasons).toContain("Live HydraDB mode is disabled by configuration.");
  });
});
