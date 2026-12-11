import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const result = Bun.spawnSync(
  [
    "bunx",
    "--no-install",
    "drizzle-kit",
    "generate",
    "--config",
    "drizzle.store.config.ts",
    ...args,
  ],
  {
    cwd: fileURLToPath(new URL("../apps/server/", import.meta.url)),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  },
);
if (result.exitCode !== 0) {
  process.exit(result.exitCode);
}
await import("./normalize-migrations");
