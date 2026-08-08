import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Environment = Record<string, string | undefined>;

export interface LoadEnvironmentOptions {
  cwd?: string;
  files?: string[];
  target?: Environment;
  override?: boolean;
}

export interface LoadedEnvironment {
  env: Environment;
  loadedFiles: string[];
}

const SECRET_NAME = /(?:api[_-]?key|token|password|secret|authorization)$/i;

function unquote(value: string): string {
  if (value.length < 2) return value;
  const quote = value[0];
  if ((quote !== '"' && quote !== "'") || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  if (quote === "'") return inner;
  return inner.replace(/\\(n|r|t|"|\\)/g, (_, escaped: string) => {
    if (escaped === "n") return "\n";
    if (escaped === "r") return "\r";
    if (escaped === "t") return "\t";
    return escaped;
  });
}

/** Minimal dotenv parser used by standalone scripts without adding a runtime dependency. */
export function parseEnvironmentFile(contents: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of contents.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const declaration = line.startsWith("export ") ? line.slice(7).trim() : line;
    const separator = declaration.indexOf("=");
    if (separator < 1) continue;
    const key = declaration.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = declaration.slice(separator + 1).trim();
    if (!value.startsWith('"') && !value.startsWith("'")) {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    parsed[key] = unquote(value);
  }
  return parsed;
}

/**
 * Loads `.env.local` followed by `.env.seed.local`. Existing process values win,
 * while the later file wins over an earlier file for values absent from process.env.
 */
export async function loadLocalEnvironment(
  options: LoadEnvironmentOptions = {},
): Promise<LoadedEnvironment> {
  const cwd = options.cwd ?? process.cwd();
  const target = options.target ?? process.env;
  const files = options.files ?? [".env.local", ".env.seed.local"];
  const originalKeys = new Set(Object.keys(target).filter((key) => target[key] !== undefined));
  const fromFiles: Record<string, string> = {};
  const loadedFiles: string[] = [];

  for (const filename of files) {
    const path = resolve(cwd, filename);
    try {
      Object.assign(fromFiles, parseEnvironmentFile(await readFile(path, "utf8")));
      loadedFiles.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  for (const [key, value] of Object.entries(fromFiles)) {
    if (options.override || !originalKeys.has(key)) target[key] = value;
  }
  return { env: target, loadedFiles };
}

export function requiredEnvironment(
  env: Environment,
  names: readonly string[],
  context: string,
): Record<string, string> {
  const missing = names.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`${context} is not configured. Missing ${missing.join(", ")}.`);
  }
  return Object.fromEntries(names.map((name) => [name, env[name]!.trim()]));
}

export function secretValues(env: Environment): string[] {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && Boolean(value?.trim()))
    .map(([, value]) => value!.trim())
    .filter((value) => value.length >= 4)
    .sort((left, right) => right.length - left.length);
}

/** Redacts configured secrets and common authorization forms from diagnostic text. */
export function redactSecrets(value: unknown, env: Environment = process.env): string {
  let text = value instanceof Error ? value.message : String(value);
  for (const secret of secretValues(env)) text = text.split(secret).join("[REDACTED]");
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}
