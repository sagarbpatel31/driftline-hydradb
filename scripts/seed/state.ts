import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { isSecretName, secretValues, type Environment } from "../env";
import { SEED_ID } from "./markers";
import type { SeedState, SeedStateEntry } from "./types";

export function seedStatePath(cwd = process.cwd()): string {
  return resolve(cwd, "seed/state.local.json");
}

export async function readSeedState(path = seedStatePath()): Promise<SeedState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<SeedState>;
    if (parsed.version !== 1 || parsed.seedId !== SEED_ID || !parsed.entries) {
      throw new Error(`Seed state at ${path} is incompatible with ${SEED_ID}.`);
    }
    return parsed as SeedState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      version: 1,
      seedId: SEED_ID,
      updatedAt: new Date(0).toISOString(),
      entries: {},
    };
  }
}

function assertStateContainsNoSecrets(state: SeedState, env: Environment): void {
  const serialized = JSON.stringify(state);
  for (const name of Object.keys(state.entries)) {
    if (isSecretName(name)) throw new Error("Refusing to persist a secret-shaped seed-state key.");
  }
  for (const secret of secretValues(env)) {
    if (serialized.includes(secret)) throw new Error("Refusing to persist provider credentials in seed state.");
  }
}

export async function writeSeedState(
  entries: readonly SeedStateEntry[],
  env: Environment,
  path = seedStatePath(),
): Promise<void> {
  const current = await readSeedState(path);
  const updatedAt = new Date().toISOString();
  const next: SeedState = {
    version: 1,
    seedId: SEED_ID,
    updatedAt,
    entries: { ...current.entries },
  };
  for (const entry of entries) {
    next.entries[entry.fixtureId] = {
      fixtureId: entry.fixtureId,
      provider: entry.provider,
      providerId: entry.providerId,
      ...(entry.url ? { url: entry.url } : {}),
      occurredAt: entry.occurredAt,
      updatedAt,
    };
  }
  assertStateContainsNoSecrets(next, env);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
