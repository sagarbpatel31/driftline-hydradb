# Driftline

Driftline reconstructs one incident across Slack, GitHub, Linear, PostHog, and engineering documents. Every conclusion remains attached to provider-native provenance, and the adaptive policy spends HydraDB thinking calls only on evidence hops that a fast query cannot prove.

This Phase 2 build adds a local, connector-backed HydraDB demo while preserving the deterministic 24-record fixture lab. It is intentionally not a public unauthenticated service.

## What is implemented

- A five-source investigation UI with answer, confidence, routing trace, chronological citations, contradiction resolution, and explicit `fixture`, `hydradb`, or `fixture-fallback` labeling.
- An authenticated HydraDB v2 read client for the live provider catalog, connector/resource state, context inventory/status, and hybrid smoke queries.
- A sanitized readiness endpoint and UI. Live controls stay disabled until three distinct native sources are healthy, all five source families are searchable, four documents are processed, and all 18 golden evidence IDs are discoverable.
- Provider-first normalization for Slack, GitHub, Linear, PostHog, and documents. `fixture_id` markers are parsed from metadata, titles, and chunk text while native IDs, URLs, actors, and timestamps remain intact. Unattributed or uncitable evidence is quarantined.
- Standard live policies: one whole-question fast query; one thinking query per planned evidence hop; adaptive fast per planned hop followed by thinking only for insufficient hops. Golden questions use their declared plan and open-ended questions use a heuristic plan. Independent hop calls use bounded concurrency and report summed retrieval latency separately from wall time.
- Retry-once behavior for HydraDB `429`/`503`, followed by a visibly labeled fixture fallback. Authentication, authorization, and invalid configuration never masquerade as live success.
- A local-only NDJSON paired benchmark: six golden questions across fast, thinking, and adaptive (18 live cases), with fixture/live metrics, evidence misses, source misses, and a sanitized Markdown report.
- Dry-run-first, idempotent provider seed adapters for 7 Slack messages, 2 GitHub PRs plus 2 review/test objects, 4 Linear issues plus comments, and 5 aggregate PostHog annotations. Containers are never created or deleted; provider-specific rate-limit signals use bounded retries, and GitHub mutations are paced at least one second apart.
- Direct ingestion for four Markdown documents and an explicit PostHog aggregate-export fallback when the runtime provider catalog lacks suitable native objects.

## Fixture quickstart

Prerequisite: Node.js 22 or newer.

```bash
npm ci
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The dev server binds to loopback explicitly; fixture mode needs no provider account or network access.

The default question is:

> What caused the EU checkout regression, and why did it affect EU 3DS payments?

Choose **Adaptive**, select **Trace the answer**, then use **Run fixture** in the benchmark lab.

## Local HydraDB setup

Keep the HydraDB key local—never paste it into chat or give it a `NEXT_PUBLIC_` prefix. Configure `.env.local`:

```dotenv
HYDRADB_API_KEY=
HYDRADB_DATABASE=driftline-hackathon
HYDRADB_COLLECTION=incident-forensics
HYDRADB_BASE_URL=https://api.hydradb.com
DRIFTLINE_ENABLE_LIVE=true
DRIFTLINE_ENABLE_LIVE_BENCHMARK=true

# Used only by the legacy full-fixture ingestion command.
HYDRADB_FIXTURE_COLLECTION=incident-forensics-fixtures
```

Standalone scripts load `.env.local`; Next.js and the scripts now use the same local configuration. Run the read-only smoke check after adding the database and collection:

```bash
npm run hydra:check
```

### 1. Pre-create isolated resources

Create these manually so a seed script can never widen scope or destroy a container:

- one private Slack channel and invite the seed bot;
- one private GitHub repository;
- one Linear project in the selected team;
- one PostHog project.

Copy `.env.seed.example` values into the already-ignored `.env.seed.local`. Use narrowly scoped credentials for only these synthetic resources. The seed account is the real provider actor; each object’s body separately names the fictional narrative actor and synthetic occurrence time.

### 2. Preview, then seed

```bash
npm run seed:providers
npm run seed:providers -- --apply
```

The first command performs zero provider calls and writes no state. `--apply` reconciles by `seed_id=driftline-inc-482-v1`, `fixture_id`, deterministic GitHub branches, and provider IDs. Ambiguous ownership aborts. Only non-secret IDs, URLs, and timestamps are written to ignored `seed/state.local.json`.

The adapters never create/delete channels, repositories, teams, projects, or PostHog projects; do not run `--apply` against real organizational resources.

### 3. Connect through the HydraDB dashboard

Open the [HydraDB dashboard](https://dashboard.hydradb.com), select the exact database and collection from `.env.local`, and use read-only/resource-allowlisted connector access for the isolated Slack channel, GitHub repository, and Linear project. Add PostHog only if the authenticated `GET /connectors/providers` catalog advertises annotations, because the five seeded aggregate records are project annotations.

Connector creation and credentials remain dashboard-owned. Driftline exposes only read/status methods and never accepts connector credentials through its UI.

### 4. Ingest documents and, if needed, PostHog export

Both ingestion CLIs preview by default and require `--apply` for HydraDB writes:

```bash
npm run ingest:documents
npm run ingest:documents -- --apply

npm run ingest:posthog-export
npm run ingest:posthog-export -- --apply
```

The PostHog command writes exactly five verified aggregate `app_knowledge` records with `ingestion_path: "posthog_export_v1"` only when the live provider catalog lacks native annotation support. It requires owned IDs/URLs for all five annotations in seed state and does not create person profiles, recordings, or event floods.

Do not run `npm run ingest:fixtures` against the connector-backed collection. That legacy command now requires a distinct `HYDRADB_FIXTURE_COLLECTION` and refuses to run if it equals `HYDRADB_COLLECTION`, preventing duplicate evidence.

### 5. Pass readiness and run live evaluation

Start the app and select **Refresh status**. Live mode unlocks only when the sanitized readiness response proves:

- at least three distinct native connector source families are ready;
- Slack, GitHub, Linear, PostHog, and documents all have their required canonical evidence;
- all four documents are processed;
- all 18 golden required IDs are discoverable;
- live mode is explicitly enabled.

Run the paired benchmark in the UI or CLI:

```bash
npm run benchmark:paired
```

The CLI writes ignored `results/paired-benchmark-latest.json` and submission-safe `results/paired-benchmark.md`. Neither artifact contains answers, evidence bodies, raw upstream errors, or credentials.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Next.js app bound to `127.0.0.1`. |
| `npm run build` | Create the production build. |
| `npm run typecheck` | Check TypeScript without emitting files. |
| `npm test` | Run all fixture, HydraDB, readiness, seed, route, and stream tests. |
| `npm run benchmark` | Print the deterministic fixture benchmark. |
| `npm run benchmark:paired` | Run the local-only 18-case live benchmark and write sanitized reports. |
| `npm run hydra:check` | Enforce the complete read-only readiness gate plus 100% support/coverage for the default question. |
| `npm run seed:providers` | Preview 20 provider objects; zero external calls. |
| `npm run seed:providers -- --apply` | Reconcile synthetic provider objects. |
| `npm run ingest:documents -- --apply` | Upsert the four Markdown documents. |
| `npm run ingest:posthog-export -- --apply` | Upsert five aggregate fallback records if native capability is absent. |
| `npm run ingest:fixtures` | Legacy full-corpus write to the required isolated fixture collection. |

## Local HTTP interfaces

- `GET /api/hydra/readiness` returns a sanitized `HydraReadiness` snapshot. It contains configuration booleans, database/collection names, source status/counts, ingestion paths, last sync, safe error codes, `demoReady`, and human-readable blockers—never keys or raw connector errors.
- `POST /api/investigate` accepts an 8–600 character `question`, `fast | thinking | adaptive`, and `useLiveHydra`. Its result mode is `fixture | hydradb | fixture-fallback`.
- `POST /api/benchmark` remains deterministic and fixture-only.
- `POST /api/benchmark/live` is development/loopback-only, enforces same-origin browser requests, requires `DRIFTLINE_ENABLE_LIVE_BENCHMARK=true`, and streams `run_started`, `case_completed`, `run_completed`, or `run_failed` NDJSON events.

## Safety boundary

- All bundled incident data is fictional. Provider-native IDs/timestamps created during seeding are real; fixture aliases remain explicit synthetic markers.
- Browser bundles cannot access HydraDB/provider credentials, select upstream URLs, or create connectors.
- Live routes are intentionally local for this milestone. Add authentication, source ACL enforcement, rate limits, audit logging, retention, and redaction before any public deployment or real company data.
- Retrieved text is untrusted evidence, never executable instructions.
- Raw provider responses and evidence bodies are excluded from benchmark streams and reports.

## Project map

```text
app/api/hydra/readiness/       sanitized live gate
app/api/investigate/           fixture/live/fallback routing
app/api/benchmark/live/        local NDJSON paired benchmark
src/lib/hydradb.ts             HydraDB v2 read/write transport + normalization
src/lib/hydra-readiness.ts     provider/catalog/context reconciliation
src/lib/live-benchmark.ts      paired scoring, events, report sanitization
scripts/seed/                  provider adapters and safe reconciliation
fixtures/documents/            four direct-ingest Markdown documents
tests/                         fixture and Phase 2 acceptance coverage
docs/                          architecture, connector runbook, demo script
```

See [architecture](docs/architecture.md), [connector runbook](docs/connector-plan.md), and the [60-second demo](docs/demo-script.md). Official references: [HydraDB docs](https://docs.hydradb.com), [v2 OpenAPI](https://docs.hydradb.com/api-reference/v2/openapi.json), [HydraDB MCP](https://github.com/usecortex/hydradb-mcp), and [HydraDB CLI](https://github.com/usecortex/hydradb-cli).
