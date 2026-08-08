import type { EvidenceRecord } from "../../src/lib/types";

export const SEED_ID = "driftline-inc-482-v1";
export const FIXTURE_LABEL = "DRIFTLINE_SYNTHETIC_FIXTURE";

export function markerLines(record: EvidenceRecord): string[] {
  return [
    FIXTURE_LABEL,
    `seed_id=${SEED_ID}`,
    `fixture_id=${record.id}`,
    `fixture_occurred_at=${record.occurredAt}`,
    `fixture_actor=${record.author}`,
    "fixture_note=synthetic narrative; provider actor is the authenticated seed account",
  ];
}

export function fixtureBody(record: EvidenceRecord): string {
  return [
    ...markerLines(record),
    "",
    record.title,
    record.summary,
    "",
    record.content,
    "",
    `fixture_entities=${record.entities.join(", ")}`,
    `fixture_tags=${record.tags.join(", ")}`,
  ].join("\n");
}

export function fixtureTitle(record: EvidenceRecord): string {
  return `[Driftline fixture] ${record.title}`;
}

export function fixtureIdFromText(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const match = text.match(/(?:^|\n)fixture_id=([a-z0-9][a-z0-9-]*)\s*(?:\n|$)/i);
  return match?.[1];
}

export function hasFixtureMarker(text: unknown, fixtureId: string): boolean {
  return (
    typeof text === "string" &&
    text.includes(FIXTURE_LABEL) &&
    text.includes(`seed_id=${SEED_ID}`) &&
    fixtureIdFromText(text) === fixtureId
  );
}

export function commentMarker(record: EvidenceRecord): string {
  return `${fixtureBody(record)}\nfixture_comment_id=${record.id}-comment`;
}
