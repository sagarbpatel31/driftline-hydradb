# Driftline: exact 60-second live demo

## Before the clock

1. Complete the isolated seed/dashboard runbook. Do not expose any environment file or provider admin screen while recording.
2. Run `npm run hydra:check`, `npm test`, and `npm run benchmark:paired`.
3. Start `npm run dev` at `http://127.0.0.1:3000`, 100% zoom.
4. Select **Refresh status** and verify:
   - **Evidence graph ready**;
   - at least 3/3 native sources;
   - 18/18 canonical evidence;
   - 4/4 documents;
   - every source is ready with an honest native/export/document badge.
5. Keep **Live data** enabled, choose **Adaptive**, and run the default root-cause question once. Confirm the header says **HydraDB result**, fact support/source coverage are 100%, and citations use native URLs/actors/times.
6. Run **Run paired live** once so the fixture/live columns and six case rows are ready; return to the top.

Never call normalized cost “dollars” or fixture timing “measured latency.”

## Clocked script

| Time | On screen / action | Say |
| --- | --- | --- |
| `0:00–0:07` | Hero and five-source constellation. Point to green source dots and HydraDB core. | “Incidents do not live in one tool. Driftline reconstructs this synthetic checkout failure across Slack, GitHub, Linear, PostHog, and the documents engineers trusted.” |
| `0:07–0:15` | Scroll to **Live connector readiness**; point to native/export badges and 18/18, 4/4 counts. | “This is not a mocked readiness light. Driftline reads HydraDB’s authenticated provider catalog, connector resources, context inventory, and document status. Live mode stays locked until the evidence graph passes every gate.” |
| `0:15–0:23` | Show the default question, Adaptive policy, enabled Live switch, and **HydraDB result** header. | “Adaptive asks HydraDB fast questions per evidence hop, checks whether each claim is provable, and spends thinking retrieval only where evidence is incomplete.” |
| `0:23–0:33` | Point to synthesized finding/confidence. | “The live answer connects PR 1842 to a stale pre-VAT PaymentIntent, the EU-only flag rollout, and `amount_mismatch` on VAT-changing 3DS carts—while the US control stayed healthy.” |
| `0:33–0:42` | Point to routing trace and latency metric. | “Independent hops run concurrently. The trace preserves every fast probe and escalation reason; the dashboard separates summed HydraDB call latency from actual end-to-end wall time.” |
| `0:42–0:50` | Scroll across evidence cards; point to provider, actor, UTC time, and link provenance. | “Canonical fixture markers make the evaluation reproducible, but the citation keeps the truthful provider-native ID, URL, actor, and timestamp. Unattributed evidence is quarantined.” |
| `0:50–1:00` | Scroll to paired benchmark; point across fixture/live accuracy, live wall time/cost, adaptive call mix, and one evidence details row. | “Six questions across three policies produce 18 live cases. We score facts only when their required evidence IDs and sources are present. Adaptive targets thinking-level quality with fewer thinking calls and lower normalized cost.” |

Stop at exactly `1:00`.

## Optional 20-second contradiction beat

Ask:

> Which document gave misleading payment sequencing guidance, and what source should engineers follow instead?

Point to the contradiction card:

> “Checkout Architecture v1 allowed intent creation before tax enrichment, but ADR-027 and the VAT v3 contract supersede it. Driftline preserves the stale source and names the authority instead of averaging them.”

## Fallback proof for rehearsal or Q&A

Rehearse this separately, not by sabotaging the main recording:

1. Mock/exercise an exhausted HydraDB `429` or `503` in the tested local path.
2. Show the amber/red **Fixture fallback** header and explicit notice.
3. Explain: “The deterministic corpus keeps the demo reproducible, and the UI tells you it is a fallback. Authentication, permission, and invalid configuration errors never receive a fake live answer.”

Do not demonstrate fallback by deleting credentials or breaking connector authorization: those correctly return errors rather than fixture success.

## Failure-safe live recording path

- If readiness is blocked before recording, use fixture mode and describe it honestly; do not claim a connector-backed result.
- If a transient query falls back during recording, keep the fallback label visible and continue with the already generated paired report.
- If paired evaluation is still running, narrate the progress counter and use the sanitized `results/paired-benchmark.md` output after the clock.
- If time slips, skip the horizontal evidence-card scroll and land on the paired table by `0:50`.
