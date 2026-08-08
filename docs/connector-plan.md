# Driftline live connector runbook

This runbook creates the isolated synthetic data plane for a local/recorded demo. It does not authorize connecting real organizational data or deploying unauthenticated live endpoints.

## Non-negotiable boundaries

- The authenticated HydraDB `GET /connectors/providers` response is authoritative for provider availability, object types, credential schema, and setup guidance.
- Connector credentials and creation remain in the HydraDB dashboard; Driftline exposes read/status methods only.
- Manually pre-create one private Slack channel, GitHub repository, Linear project, and PostHog project. Seed scripts populate but never create or delete those containers.
- Use provider credentials scoped to only those resources. Connector access should be read-only and resource-allowlisted.
- Every object is synthetic and marked with `seed_id=driftline-inc-482-v1` plus a canonical `fixture_id`.
- Native provider actor/ID/time are truthful. Fictional incident actors/times are explicitly narrative marker fields.
- Keep direct full-fixture ingestion in `HYDRADB_FIXTURE_COLLECTION`, never the connector-backed `HYDRADB_COLLECTION`.

## Step 1: complete local configuration

`.env.local`:

```dotenv
HYDRADB_API_KEY=<server-only>
HYDRADB_DATABASE=driftline-hackathon
HYDRADB_COLLECTION=incident-forensics
HYDRADB_BASE_URL=https://api.hydradb.com
DRIFTLINE_ENABLE_LIVE=true
DRIFTLINE_ENABLE_LIVE_BENCHMARK=true
HYDRADB_FIXTURE_COLLECTION=incident-forensics-fixtures
```

`.env.seed.local` is already ignored. Fill it from `.env.seed.example` without copying values into chat, issues, screenshots, or reports.

## Step 2: prepare isolated provider resources

### Slack

Create a private incident channel and invite the bot. Grant only the history/read and message-write capabilities needed for that channel. The seed produces seven serialized messages and preserves returned message timestamps. Reruns page channel history and reconcile by marker; ambiguous duplicate ownership aborts.

### GitHub

Create a private repository. Use a fine-grained token limited to that repository with contents and pull-request write access plus the narrow check/action read access needed for evidence. The seed uses deterministic `driftline/fixture-pr-*` branches, two draft PRs, and two COMMENT reviews/test objects. It never impersonates an approval and does not use the local `gh` login. Mutative REST calls are serialized with at least one second between them, following GitHub's secondary-rate-limit guidance.

### Linear

Create a project in the target team. Scope the API key to the minimum issue/comment write capability available. The seed creates four issues and one marked comment per issue; issue and comment pagination is reconciled on rerun.

### PostHog

Create a separate project. Use a personal API key scoped to project annotation read/write. The seed creates five project-level aggregate annotations only—no person profiles, recordings, cohorts of real users, or large event volume. `POSTHOG_PROJECT_API_KEY` is reserved for future capture/export use and is currently optional.

## Step 3: preview and apply provider seed

```bash
npm run seed:providers
```

Expected dry-run inventory:

| Source | Objects |
| --- | ---: |
| Slack | 7 messages |
| GitHub | 2 PRs + 2 review/test records |
| Linear | 4 issues + marked comments |
| PostHog | 5 aggregate annotations |
| Documents | 4 Markdown files, handled separately |

The dry run makes zero network calls and writes no state. Inspect the configured resource IDs, then apply deliberately:

```bash
npm run seed:providers -- --apply
```

Successful reconciliation writes only non-secret mappings to ignored `seed/state.local.json`. If a title/branch/marker collision cannot prove ownership, the run stops instead of modifying that object.

## Step 4: configure HydraDB dashboard connectors

In [dashboard.hydradb.com](https://dashboard.hydradb.com):

1. Select `HYDRADB_DATABASE` and `HYDRADB_COLLECTION`.
2. Inspect the runtime provider detail and supported object types.
3. Create Slack, GitHub, and Linear connectors using provider read credentials distinct from seed write credentials where practical.
4. Discover resources and select only the isolated channel/repository/team-project.
5. Start sync/backfill and wait for a successful resource cursor/status.
6. Add PostHog only if the catalog exposes annotations, the exact seeded object type.

Do not select an entire workspace or organization. Do not copy provider credentials into Driftline, source metadata, benchmark input, or logs.

## Step 5: direct ingestion paths

Preview and ingest the four Markdown documents:

```bash
npm run ingest:documents
npm run ingest:documents -- --apply
```

Each file retains canonical ID, seed markers, synthetic occurrence time/actor, source kind, relations, and `ingestion_path=document_upload_v1`.

If the runtime PostHog provider lacks annotation objects, use the honest export path:

```bash
npm run ingest:posthog-export
npm run ingest:posthog-export -- --apply
```

The command checks the authenticated provider catalog before writing. It refuses export when suitable native aggregate support exists; otherwise it upserts exactly five `app_knowledge` records with `ingestion_path=posthog_export_v1`, retaining safe native IDs/URLs from seed state when available.

## Step 6: verify readiness

```bash
npm run hydra:check
npm run dev
```

Open `http://127.0.0.1:3000` and select **Refresh status**. The dev server is bound explicitly to loopback, and live API requests with an `Origin` must be same-origin. `demoReady` requires:

1. configuration and authentication verified;
2. three distinct native source families in `ready` state;
3. all five source families searchable;
4. all four documents processed;
5. all 18 golden required canonical evidence IDs discoverable;
6. live mode explicitly enabled.

The PostHog card must say either **native** or **export** truthfully. Any connector read/sync failure becomes `degraded` with a safe error code; raw provider messages never reach the browser.

## Step 7: evaluate and record

Run the default adaptive question and verify 100% fact support/source coverage. Then run:

```bash
npm run benchmark:paired
```

Acceptance targets:

- adaptive: 6/6 provenance-backed live answers;
- at least 90% mean evidence recall;
- fewer thinking calls and lower normalized cost than thinking-only;
- visible fixture fallback after exhausted `429`/`503` retries;
- no secrets in browser bundles, route responses, logs, manifests, state, JSON, or Markdown reports.

## Recovery and reruns

- Seed reruns reuse a single marked remote object; they never create a second owned copy.
- Multiple marked matches or unowned deterministic branch/title collisions abort and require manual inspection.
- Provider listing uses bounded pagination. Transient `429` and safe read-`503` calls retry in a bounded way. Linear's HTTP-400 GraphQL `RATELIMITED` envelope retries once using `retryAfter`; GitHub `403` retries only when `Retry-After` or `X-RateLimit-Remaining: 0` proves it is a rate limit.
- Never “clean up” with a broad automated delete. If a synthetic object must be removed, inspect the exact provider-native ID in state and remove it manually through the provider UI.
- If native PostHog support later appears, stop using export ingestion and reconcile duplicate canonical IDs before switching paths.

## Security checklist

- [ ] `.env.local`, `.env.seed.local`, and `seed/state.local.json` remain ignored.
- [ ] No token uses a `NEXT_PUBLIC_` name.
- [ ] Connected resources contain only isolated synthetic data.
- [ ] Dashboard connector access is read-only and resource-allowlisted.
- [ ] Seed credentials have no container administration/delete permission.
- [ ] Live and paired routes remain loopback-only and same-origin for the recorded milestone.
- [ ] Browser/network inspection shows no keys, authorization headers, or raw upstream errors.
- [ ] The sanitized report contains only metrics, canonical IDs, and source misses.

## Official references

- [HydraDB v2 OpenAPI](https://docs.hydradb.com/api-reference/v2/openapi.json)
- [HydraDB dashboard](https://dashboard.hydradb.com)
- [Slack `chat.postMessage`](https://docs.slack.dev/reference/methods/chat.postMessage/)
- [GitHub pull request REST API](https://docs.github.com/en/rest/pulls/pulls)
- [Linear GraphQL](https://linear.app/developers/graphql)
- [PostHog API](https://posthog.com/docs/api)
