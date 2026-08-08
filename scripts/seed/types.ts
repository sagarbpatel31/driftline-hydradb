import type { EvidenceRecord, EvidenceSource } from "../../src/lib/types";
import type { Environment } from "../env";
import type { FetchLike } from "./http";

export type SeedProvider = Exclude<EvidenceSource, "document">;

export interface SeedStateEntry {
  fixtureId: string;
  provider: SeedProvider;
  providerId: string;
  url?: string;
  occurredAt: string;
  updatedAt: string;
}

export interface SeedState {
  version: 1;
  seedId: string;
  updatedAt: string;
  entries: Record<string, SeedStateEntry>;
}

export interface SeedLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SeedContext {
  apply: true;
  env: Environment;
  fetchImpl: FetchLike;
  logger: SeedLogger;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface ProviderSeedResult {
  provider: SeedProvider;
  expected: number;
  created: number;
  reused: number;
  entries: SeedStateEntry[];
}

export interface ProviderAdapter {
  provider: SeedProvider;
  requiredEnvironment: readonly string[];
  apply(records: readonly EvidenceRecord[], context: SeedContext): Promise<ProviderSeedResult>;
}

export interface SeedRunResult {
  mode: "dry-run" | "apply";
  seedId: string;
  providers: ProviderSeedResult[];
  totalExpected: number;
  totalCreated: number;
  totalReused: number;
  statePath?: string;
}
