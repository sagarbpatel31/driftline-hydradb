import { pathToFileURL } from "node:url";

import { loadLocalEnvironment, redactSecrets } from "./env";
import { seedProviders } from "./seed/runner";

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const unknown = argv.filter((argument) => argument !== "--apply");
  if (unknown.length > 0) throw new Error(`Unknown seed argument: ${unknown.join(", ")}.`);
  await loadLocalEnvironment();
  const result = await seedProviders({ apply: argv.includes("--apply") });
  if (result.mode === "apply") {
    console.log(
      `Provider reconciliation complete: ${result.totalCreated} created, ${result.totalReused} reused, ${result.totalExpected} total.`,
    );
    console.log(`Non-secret object mapping written to ${result.statePath}.`);
  }
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main().catch((error) => {
    console.error(redactSecrets(error));
    process.exitCode = 1;
  });
}
