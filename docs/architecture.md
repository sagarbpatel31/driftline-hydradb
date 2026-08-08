# Driftline Phase 2 architecture

## Outcome

Driftline turns one incident question into a cited finding, an inspectable retrieval trace, a chronological evidence chain, contradiction resolution, and comparable retrieval measurements. Phase 2 preserves the deterministic fixture engine while adding a separately gated connector-backed HydraDB path.

```mermaid
flowchart LR
    U["Local investigator"] --> N["Next.js server routes"]
    N --> G{"Readiness + explicit live gate"}
    G -->|"Fixture selected"| F["24-record fixture engine"]
    G -->|"Live ready"| H["HydraDB v2 query"]
    H --> M["Provider mappers + canonical markers"]
    M --> Q{"Stable source + citation?"}
    Q -->|"No"| X["Quarantine"]
    Q -->|"Yes"| A["Adaptive evidence sufficiency"]
    F --> A
    A --> O["Answer + trace + evidence + metrics"]
    O --> U
```

The browser never talks to HydraDB or a provider directly. It receives only normalized evidence, sanitized readiness, safe error labels, and benchmark metrics.

## Data planes

### Fixture plane

`src/lib/fixtures.ts` contains 24 synthetic evidence records: 7 Slack, 4 GitHub, 4 Linear, 5 PostHog, and 4 documents. Six golden questions define fact-level hops, required evidence IDs, and required source families. Fixture latency and cost are deterministic comparison units, not measured provider performance or billing.

The legacy full-fixture HydraDB writer requires `HYDRADB_FIXTURE_COLLECTION` and refuses to use the connector-backed `HYDRADB_COLLECTION`. This prevents native connector records and direct duplicates from entering the same collection.

### Connector plane

Provider containers are manually pre-created and populated with synthetic objects carrying:

```text
DRIFTLINE_SYNTHETIC_FIXTURE
seed_id=driftline-inc-482-v1
fixture_id=<canonical evidence ID>
fixture_occurred_at=<synthetic ISO timestamp>
fixture_actor=<fictional narrative actor>
fixture_note=synthetic narrative; provider actor is the authenticated seed account
```

Slack, GitHub, and Linear are the preferred native spine. PostHog is native only when the authenticated runtime catalog advertises annotations, because that is the object type produced by the seed adapter. Otherwise the five verified aggregate records use direct `app_knowledge` ingestion labeled `posthog_export_v1`. Documents use direct file ingestion labeled `document_upload_v1`.

Connector creation, credentials, resource discovery, and allowlisting remain in the HydraDB dashboard. Application code is read-only with respect to connectors.

## HydraDB v2 boundary

The server client fixes database, collection, base URL, and credentials from local environment variables. Requests use `Authorization: Bearer ...` and `API-Version: 2`; JSON requests add `Content-Type: application/json`. Multipart ingestion lets `fetch` create the boundary.

| Method and path | Driftline use |
| --- | --- |
| `GET /connectors/providers` | Authenticated provider/object capability catalog; authoritative at runtime. |
| `GET /connectors` | Connector inventory and status. |
| `GET /connectors/{id}` | Single connector inspection. |
| `GET /connectors/{id}/resources` | Resource allowlist/status reconciliation. |
| `POST /context/list` | Canonical evidence inventory and metadata. |
| `GET /context/status` | Document processing state. |
| `POST /query` | Fast/thinking hybrid retrieval and smoke queries. |
| `POST /context/ingest` | Explicit document and aggregate-export ingestion only. |

The client accepts the v2 `{ success, data, error, meta }` envelope, documented `{ detail: { message, error_code } }` failures, and documented direct connector read shapes. It rejects malformed success envelopes and non-JSON failures. Read operations retry `429` or `503` exactly once; `401` and `403` are never retried or converted into fixture success.

## Canonicalization and provenance

Connector-native IDs are truthful but differ from the golden aliases. `extractHydraCanonicalId` searches metadata, titles, and chunk text for `fixture_id` / `source_record_id` markers that correspond to the bundled corpus. Scoring uses that canonical ID while normalized metadata retains:

- provider-native object/source ID;
- canonical provider URL;
- native actor/author;
- native event timestamp and Hydra indexing timestamp;
- provider/object kind, resource metadata, tags, entities, and relations.

Provider mappers run before the generic mapper and understand common Slack, GitHub, Linear, PostHog, and document fields. A connector chunk is quarantined if the source family cannot be identified or it lacks a stable native ID/URL. The UI therefore never upgrades unattributed text into a citation.

## Live retrieval policy

### Fast

Fast sends one whole-question HydraDB hybrid query with `mode: "fast"`.

### Thinking

Thinking sends one `mode: "thinking"` query per planned evidence hop. Golden questions use their declared fact plan; unknown questions use the deterministic heuristic planner. Up to three independent hops run concurrently.

### Adaptive

Adaptive sends a fast query per planned hop with concurrency bounded at three. Golden questions use required canonical anchors; heuristic hops use their declared evidence expectations when available. Each result passes a hop sufficiency gate:

- required canonical anchors must be present;
- relevance must clear the configured floor;
- stale evidence must include the record that supersedes it.

Only insufficient hops run a thinking query. Their results are merged by canonical ID, retaining the highest retrieval score.

Each investigation reports two different times:

- `retrievalLatencyMs`: sum of individual HydraDB call durations, including overlapped calls;
- `wallClockMs`: user-observed end-to-end duration.

This makes concurrency visible instead of pretending summed network duration equals elapsed time.

## Readiness gate

`GET /api/hydra/readiness` forces a fresh, no-store read and returns a sanitized `HydraReadiness`. The internal evaluator is cached briefly for server rendering and repeated live checks.

```mermaid
flowchart TD
    C["API key + database + collection"] --> A["Authentication verified"]
    A --> P["Runtime provider catalog"]
    A --> K["Connector/resource status"]
    A --> I["Context inventory + document status"]
    P --> R{"At least 3 distinct native sources ready?"}
    K --> R
    I --> S{"All 5 families searchable?"}
    S --> D{"4 documents processed?"}
    D --> E{"18 required IDs discoverable?"}
    E --> L{"DRIFTLINE_ENABLE_LIVE=true?"}
    L -->|"Yes"| OK["demoReady=true"]
    R -->|"No"| B["Blocking reasons"]
    S -->|"No"| B
    D -->|"No"| B
    E -->|"No"| B
    L -->|"No"| B
```

Per-source state is `missing | syncing | ready | degraded`; ingestion path is `native | export | document`. Error messages from HydraDB are reduced to allowlisted/synthetic error codes. The response never contains credentials, raw connector errors, or evidence bodies.

The UI disables live investigation and paired evaluation until readiness passes. The API repeats the check, so a crafted browser request cannot bypass it.

## Failure policy

`POST /api/investigate` has three honest result modes:

- `fixture`: the user explicitly selected the deterministic local engine;
- `hydradb`: readiness passed and the live query succeeded;
- `fixture-fallback`: HydraDB still returned `429` or `503` after the client’s one retry.

The fallback carries only `HYDRA_RATE_LIMITED` or `HYDRA_UNAVAILABLE` plus `retryable: true`; the header and notice label it visibly. Missing configuration, disabled live mode, readiness blockers, `401`, and `403` return errors and no fixture answer.

## Paired benchmark

`POST /api/benchmark` remains the deterministic fixture-only contract. `POST /api/benchmark/live` is a separate loopback-bound development endpoint requiring a same-origin browser request, `DRIFTLINE_ENABLE_LIVE_BENCHMARK=true`, and `demoReady=true`.

The live endpoint runs six questions × three strategies in a strict sequence and streams NDJSON:

- `run_started` — sanitized readiness and total count;
- `case_completed` — strategy metrics, canonical IDs, evidence/source misses;
- `run_completed` — paired report and deltas;
- `run_failed` — safe code/message and completed count.

No event contains an answer, evidence body, provider credential, or raw connector error. `PairedBenchmarkReport` includes fixture/live accuracy, evidence recall, source coverage, calls, escalation rate, normalized cost, summed retrieval latency, measured wall time, and per-strategy live-minus-fixture deltas.

The CLI writes ignored JSON and a sanitized submission Markdown report. Live cost remains a normalized comparison, not HydraDB pricing.

## Seed/write safety

Provider seed CLIs are dry-run by default. `--apply` validates all provider credentials before the first call, then reconciles remote objects by visible ownership markers or deterministic branches. Multiple owners and unmarked collisions abort. Read pagination is bounded; generic `429` and safe read-`503` responses retry with bounded delay. Linear's HTTP-400 `RATELIMITED` envelope retries once, and GitHub `403` retries only with explicit rate-limit headers; GitHub writes are paced at least one second apart. State writes are atomic, mode `0600`, and secret-scanned.

The state file contains only fixture/provider IDs, URLs, occurrence/update timestamps, version, and seed ID. It is ignored. Scripts never create/delete provider containers and never create PostHog person profiles, session recordings, or bulk events.

## Trust boundaries and deployment scope

- Keys stay in ignored server-side environment files and are never serialized to client props.
- Browser input cannot select upstream credentials, database, collection, or base URL.
- Provider and Hydra errors are sanitized at response, log, stream, state, and report boundaries.
- Evidence text is untrusted data and is not executed.
- Database/collection isolation is not presented as end-user authorization.
- Phase 2 is local/recorded. Public deployment requires application authentication, source ACL enforcement, rate limiting, audit logging, retention/deletion controls, and production redaction.

## References

- [HydraDB v2 OpenAPI](https://docs.hydradb.com/api-reference/v2/openapi.json)
- [HydraDB documentation](https://docs.hydradb.com)
- [HydraDB MCP contract](https://github.com/usecortex/hydradb-mcp/blob/main/CONTRACT.md)
