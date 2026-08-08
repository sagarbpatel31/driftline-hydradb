import { FIXTURE_RECORDS } from "../../src/lib/fixtures";
import type { EvidenceRecord } from "../../src/lib/types";
import { redactSecrets, requiredEnvironment, type Environment } from "../env";
import type { FetchLike } from "./http";
import { SEED_ID } from "./markers";
import { seedStatePath, writeSeedState } from "./state";
import type {
  ProviderAdapter,
  ProviderSeedResult,
  SeedLogger,
  SeedProvider,
  SeedRunResult,
} from "./types";
import { githubAdapter } from "./adapters/github";
import { linearAdapter } from "./adapters/linear";
import { posthogAdapter } from "./adapters/posthog";
import { slackAdapter } from "./adapters/slack";

export const PROVIDER_ADAPTERS: readonly ProviderAdapter[] = [
  slackAdapter,
  githubAdapter,
  linearAdapter,
  posthogAdapter,
];

const EXPECTED_PROVIDER_COUNTS: Record<SeedProvider, number> = {
  slack: 7,
  github: 4,
  linear: 4,
  posthog: 5,
};

const consoleLogger: SeedLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

export interface SeedProvidersOptions {
  apply: boolean;
  cwd?: string;
  env?: Environment;
  fetchImpl?: FetchLike;
  logger?: SeedLogger;
  records?: readonly EvidenceRecord[];
  adapters?: readonly ProviderAdapter[];
  sleep?: (milliseconds: number) => Promise<void>;
}

async function sleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function sanitizedLogger(logger: SeedLogger, env: Environment): SeedLogger {
  return {
    info: (message) => logger.info(redactSecrets(message, env)),
    warn: (message) => logger.warn(redactSecrets(message, env)),
    error: (message) => logger.error(redactSecrets(message, env)),
  };
}

export function validateFixtureCorpus(records: readonly EvidenceRecord[]): void {
  const native = records.filter((record) => record.source !== "document");
  if (records.length !== 24 || native.length !== 20) {
    throw new Error(`Expected 24 fixtures with 20 provider objects; received ${records.length}/${native.length}.`);
  }
  for (const [provider, expected] of Object.entries(EXPECTED_PROVIDER_COUNTS)) {
    const actual = native.filter((record) => record.source === provider).length;
    if (actual !== expected) throw new Error(`Expected ${expected} ${provider} fixtures; received ${actual}.`);
  }
  if (new Set(records.map((record) => record.id)).size !== records.length) {
    throw new Error("Fixture IDs must be unique before provider seeding.");
  }
}

export async function seedProviders(options: SeedProvidersOptions): Promise<SeedRunResult> {
  const env = options.env ?? process.env;
  const records = options.records ?? FIXTURE_RECORDS;
  const adapters = options.adapters ?? PROVIDER_ADAPTERS;
  const logger = sanitizedLogger(options.logger ?? consoleLogger, env);
  validateFixtureCorpus(records);

  const selected = new Set(adapters.map((adapter) => adapter.provider));
  if (selected.size !== adapters.length) throw new Error("Each seed provider may be selected only once.");
  const providerRecords = new Map(
    adapters.map((adapter) => [
      adapter.provider,
      records.filter((record) => record.source === adapter.provider),
    ]),
  );
  const totalExpected = [...providerRecords.values()].reduce((sum, items) => sum + items.length, 0);

  if (!options.apply) {
    const providers: ProviderSeedResult[] = adapters.map((adapter) => ({
      provider: adapter.provider,
      expected: providerRecords.get(adapter.provider)?.length ?? 0,
      created: 0,
      reused: 0,
      entries: [],
    }));
    logger.info(`Dry run: ${totalExpected} provider objects are planned for seed_id=${SEED_ID}.`);
    for (const provider of providers) logger.info(`  ${provider.provider}: ${provider.expected}`);
    logger.info("No provider API was called and no local state was written. Pass --apply to reconcile remote objects.");
    return {
      mode: "dry-run",
      seedId: SEED_ID,
      providers,
      totalExpected,
      totalCreated: 0,
      totalReused: 0,
    };
  }

  if (!options.fetchImpl && !globalThis.fetch) throw new Error("This runtime does not provide fetch().");
  // Validate every provider before the first external call to avoid a partially
  // seeded run caused solely by a missing credential later in the sequence.
  for (const adapter of adapters) {
    requiredEnvironment(env, adapter.requiredEnvironment, `${adapter.provider} seeding`);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const path = seedStatePath(options.cwd);
  const providers: ProviderSeedResult[] = [];
  for (const adapter of adapters) {
    const result = await adapter.apply(providerRecords.get(adapter.provider) ?? [], {
      apply: true,
      env,
      fetchImpl,
      logger,
      sleep: options.sleep ?? sleep,
    });
    if (result.expected !== result.created + result.reused || result.entries.length !== result.expected) {
      throw new Error(`${adapter.provider} returned an incomplete reconciliation result.`);
    }
    providers.push(result);
    await writeSeedState(result.entries, env, path);
    logger.info(`${adapter.provider}: ${result.created} created, ${result.reused} reused.`);
  }

  const totalCreated = providers.reduce((sum, result) => sum + result.created, 0);
  const totalReused = providers.reduce((sum, result) => sum + result.reused, 0);
  return {
    mode: "apply",
    seedId: SEED_ID,
    providers,
    totalExpected,
    totalCreated,
    totalReused,
    statePath: path,
  };
}
