import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { logError, logInfo } from "../shared/process-log";
import { ChatLogFiles, chatLogDir } from "./chat-log";
import { exportToPi, liveWorkOutsideRoot, needsExport } from "./pi-migration";

export type RollbackResult = {
  readonly agentId: string;
  readonly exported?: number;
  readonly skipped?: string;
  readonly failed?: string;
};

const ROLLBACK_MODEL = { provider: "crumble", model: "rollback" };

// Run while the server is stopped. Only built-in Pi tasks are registered and no model provider exists, so
// scheduling can settle writes and abort handlers but cannot run a model turn.
export async function exportAllToPi(
  dataDir: string,
): Promise<Array<RollbackResult>> {
  const dir = chatLogDir(dataDir);
  const names = await readdir(dir).catch(() => []);
  const logs = new ChatLogFiles(dir);
  const results: Array<RollbackResult> = [];

  try {
    for (const name of names.filter((each) => each.endsWith(".sqlite"))) {
      const agentId = name.slice(0, -".sqlite".length);
      // One bot's failure must not keep the others on a log Pi cannot see.
      results.push(
        await exportBot(dataDir, logs, agentId).catch((error: unknown) => ({
          agentId,
          failed: error instanceof Error ? error.message : String(error),
        })),
      );
    }
  } finally {
    await logs.close();
  }

  return results;
}

async function exportBot(
  dataDir: string,
  logs: ChatLogFiles,
  agentId: string,
): Promise<RollbackResult> {
  const log = await logs.open(agentId);

  if (!needsExport(log)) {
    return { agentId, exported: 0 };
  }
  const storage = await openNodeSqliteStorage(
    join(dataDir, "agents", `${agentId}.sqlite`),
  );
  const pi = await Harness.open(
    storage,
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  ).catch(async (error: unknown) => {
    await storage.close(BACKGROUND_CONTEXT);
    throw error;
  });

  try {
    const elsewhere = await liveWorkOutsideRoot(pi);

    if (elsewhere.length) {
      return {
        agentId,
        skipped: `live Pi work in conversations ${elsewhere.join(", ")}`,
      };
    }
    const { exported } = await exportToPi(log, pi, ROLLBACK_MODEL);

    return { agentId, exported };
  } finally {
    await pi.close(BACKGROUND_CONTEXT);
  }
}

if (import.meta.main) {
  const dataDir = process.argv[2];

  if (dataDir) {
    for (const result of await exportAllToPi(dataDir)) {
      if (result.failed) {
        process.exitCode = 1;
        logError(`${result.agentId}: failed, ${result.failed}`);
        continue;
      }

      if (result.skipped) {
        process.exitCode = 1;
      }
      logInfo(
        result.skipped
          ? `${result.agentId}: skipped, ${result.skipped}`
          : `${result.agentId}: exported ${result.exported}`,
      );
    }
  } else {
    logError("Usage: bun apps/server/src/chat-log/rollback.ts <dataDir>");
    process.exitCode = 2;
  }
}
