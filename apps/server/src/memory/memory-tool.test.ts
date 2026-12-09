import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { agentInput, type Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { conversationIdOf } from "../shared/entry-ids";
import {
  initializeProfile,
  profileRevision,
  readProfile,
  updateProfile,
} from "../bot-store/profile-folder";
import { memoryExtension, searchMemoryNote } from "./memory-tool";

type ToolApi = Parameters<
  ReturnType<typeof memoryExtension>["tool"]["execute"]
>[1];

function memoryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-memory-tool-"));
  const agent: Agent = {
    ...agentInput.omit({ desktopModel: true }).parse({ name: "Memory bot" }),
    avatar: defaultAvatarDefinition("test"),
    memory: "Initial memory",
    id: crypto.randomUUID(),
    createdAt: "",
    updatedAt: "",
  };
  initializeProfile(directory, agent.id, agent);
  agent.profileRevision = profileRevision(agent);
  const snapshot = () => ({
    ...agent,
    ...readProfile(directory, agent.id),
    profileRevision: profileRevision(readProfile(directory, agent.id)),
  });
  const api = { conversationId: conversationIdOf(1) } as ToolApi;
  const store = {
    readMemory: () => readProfile(directory, agent.id).memory,
    writeMemory: (id: string, content: string, expected?: string) =>
      updateProfile(directory, id, { memory: content }, expected),
  };
  const { tool } = memoryExtension(agent, store, snapshot);
  const run = (action: "write" | "append", content: string) =>
    tool.execute({ action, content }, api, BACKGROUND_CONTEXT);
  return {
    agent,
    store,
    api,
    snapshot,
    run,
    edit: (patch: { memory?: string; instructions?: string }) =>
      updateProfile(directory, agent.id, patch),
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

describe("memory writes", () => {
  for (const action of ["write", "append"] as const) {
    test(`rejects stale ${action} without replacing the owner's memory`, async () => {
      const fixture = memoryFixture();
      try {
        fixture.edit({ memory: "Owner's newer memory" });
        await expect(fixture.run(action, "Unsaved bot draft")).rejects.toThrow(
          "Unsaved bot draft",
        );
        expect(fixture.snapshot().memory).toBe("Owner's newer memory");
      } finally {
        fixture.close();
      }
    });
  }

  test("accepts successive writes from the same turn", async () => {
    const fixture = memoryFixture();
    try {
      await fixture.run("write", "First saved note");
      await fixture.run("append", "Second saved note");
      expect(fixture.snapshot().memory).toBe(
        "First saved note\nSecond saved note",
      );
    } finally {
      fixture.close();
    }
  });

  test("does not rebase a successful writer onto a later owner profile edit", async () => {
    const fixture = memoryFixture();
    try {
      await fixture.run("write", "First saved note");
      fixture.edit({ instructions: "Owner's newer instructions" });
      await expect(fixture.run("append", "Unsaved addition")).rejects.toThrow(
        "profile changed",
      );
      expect(fixture.snapshot().memory).toBe("First saved note");
      expect(fixture.snapshot().instructions).toBe(
        "Owner's newer instructions",
      );
    } finally {
      fixture.close();
    }
  });

  test("uses the turn snapshot rather than the agent captured by a cached extension", async () => {
    const fixture = memoryFixture();
    try {
      let turn = fixture.agent;
      const { tool } = memoryExtension(
        fixture.agent,
        fixture.store,
        fixture.snapshot,
        () => turn,
      );
      await tool.execute(
        { action: "write", content: "First turn note" },
        fixture.api,
        BACKGROUND_CONTEXT,
      );
      fixture.edit({ memory: "Owner's newer memory" });
      turn = fixture.snapshot();
      await tool.execute(
        { action: "append", content: "New turn addition" },
        fixture.api,
        BACKGROUND_CONTEXT,
      );
      expect(fixture.snapshot().memory).toBe(
        "Owner's newer memory\nNew turn addition",
      );
    } finally {
      fixture.close();
    }
  });
});

describe("searchMemoryNote", () => {
  const note = [
    "# Owner",
    "- Lives in Berlin",
    "- Prefers concise answers",
    "",
    "# Projects",
    "- Crumble uses Effect and Bun",
    "- Deployments run on Fly.io",
  ].join("\n");

  test("finds matching lines case-insensitively with surrounding context", () => {
    expect(searchMemoryNote(note, "berlin")).toEqual([
      {
        line: 2,
        snippet: "# Owner\n- Lives in Berlin\n- Prefers concise answers",
      },
    ]);
  });

  test("returns an empty list for blank or unmatched queries", () => {
    expect(searchMemoryNote(note, "   ")).toEqual([]);
    expect(searchMemoryNote(note, "kubernetes")).toEqual([]);
    expect(searchMemoryNote("", "berlin")).toEqual([]);
  });
});
