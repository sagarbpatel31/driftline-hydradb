import type { EvidenceRecord } from "../../../src/lib/types";
import { requiredEnvironment } from "../../env";
import { fixtureBody, fixtureTitle, hasFixtureMarker } from "../markers";
import { requestJson } from "../http";
import type { ProviderAdapter, SeedContext, SeedStateEntry } from "../types";

interface SlackMessage {
  ts: string;
  text?: string;
}

interface SlackResponse {
  ok: boolean;
  error?: string;
  messages?: SlackMessage[];
  message?: SlackMessage;
  ts?: string;
  permalink?: string;
  response_metadata?: { next_cursor?: string };
}

function slackHeaders(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" };
}

function assertSlackOk(response: SlackResponse, operation: string): void {
  if (!response.ok) {
    const code = /^[a-z0-9_]+$/i.test(response.error ?? "") ? ` (${response.error})` : "";
    throw new Error(`Slack rejected ${operation}${code}.`);
  }
}

async function listMessages(context: SeedContext, token: string, channel: string): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = [];
  let cursor = "";
  const seenCursors = new Set<string>();
  for (let page = 0; page < 100; page += 1) {
    const params = new URLSearchParams({ channel, limit: "200", inclusive: "true" });
    if (cursor) params.set("cursor", cursor);
    const { data } = await requestJson<SlackResponse>(
      context.fetchImpl,
      `https://slack.com/api/conversations.history?${params}`,
      { method: "GET", headers: slackHeaders(token) },
      { provider: "Slack" },
    );
    assertSlackOk(data, "conversations.history");
    messages.push(...(data.messages ?? []));
    const next = data.response_metadata?.next_cursor?.trim() ?? "";
    if (!next) return messages;
    if (page === 99) {
      throw new Error("Slack pagination exceeded the 100-page safety limit.");
    }
    if (seenCursors.has(next)) throw new Error("Slack pagination returned a repeated cursor.");
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error("Slack pagination did not complete.");
}

export const slackAdapter: ProviderAdapter = {
  provider: "slack",
  requiredEnvironment: ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"],

  async apply(records: readonly EvidenceRecord[], context: SeedContext) {
    const config = requiredEnvironment(context.env, this.requiredEnvironment, "Slack seeding");
    const remote = await listMessages(context, config.SLACK_BOT_TOKEN, config.SLACK_CHANNEL_ID);
    const entries: SeedStateEntry[] = [];
    let created = 0;
    let reused = 0;

    for (const record of records) {
      const matches = remote.filter((message) => hasFixtureMarker(message.text, record.id));
      if (matches.length > 1) throw new Error(`Slack conflict: multiple objects claim ${record.id}.`);
      if (matches.length === 0) {
        const titleCollision = remote.some(
          (message) =>
            (message.text?.includes(fixtureTitle(record)) || message.text?.includes(record.title)) &&
            !hasFixtureMarker(message.text, record.id),
        );
        if (titleCollision) throw new Error(`Slack conflict: an unowned object matches ${record.id}.`);
        const { data } = await requestJson<SlackResponse>(
          context.fetchImpl,
          "https://slack.com/api/chat.postMessage",
          {
            method: "POST",
            headers: slackHeaders(config.SLACK_BOT_TOKEN),
            body: JSON.stringify({
              channel: config.SLACK_CHANNEL_ID,
              text: fixtureBody(record),
              unfurl_links: false,
              unfurl_media: false,
            }),
          },
          { provider: "Slack" },
        );
        assertSlackOk(data, "chat.postMessage");
        const timestamp = data.ts ?? data.message?.ts;
        if (!timestamp) throw new Error(`Slack did not return an object ID for ${record.id}.`);
        matches.push({ ts: timestamp, text: fixtureBody(record) });
        remote.push(matches[0]);
        created += 1;
        // Slack documents approximately one message/second per channel. The
        // main seed runner injects a real delay; tests can inject a zero-delay clock.
        await context.sleep?.(1_050);
      } else {
        reused += 1;
      }
      const object = matches[0];
      const permalinkResponse = await requestJson<SlackResponse>(
        context.fetchImpl,
        `https://slack.com/api/chat.getPermalink?channel=${encodeURIComponent(config.SLACK_CHANNEL_ID)}&message_ts=${encodeURIComponent(object.ts)}`,
        { method: "GET", headers: slackHeaders(config.SLACK_BOT_TOKEN) },
        { provider: "Slack" },
      );
      assertSlackOk(permalinkResponse.data, "chat.getPermalink");
      if (!permalinkResponse.data.permalink) {
        throw new Error(`Slack did not return a permalink for ${record.id}.`);
      }
      entries.push({
        fixtureId: record.id,
        provider: "slack",
        providerId: object.ts,
        url: permalinkResponse.data.permalink,
        occurredAt: record.occurredAt,
        updatedAt: new Date().toISOString(),
      });
    }

    return { provider: "slack", expected: records.length, created, reused, entries };
  },
};
