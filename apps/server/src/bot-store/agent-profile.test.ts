import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";
import { AgentRepository } from "./agent-repository";
import { ConversationRepository } from "./conversation-repository";

const directories: string[] = [];
const stores = new Set<Store>();

const open = (directory: string) => {
  const store = new Store(directory);
  stores.add(store);
  return store;
};

const close = (store: Store) => {
  store.close();
  stores.delete(store);
};

const makeDirectory = () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-profile-"));
  directories.push(directory);
  return directory;
};

const input = agentInput.parse({
  name: "Archivist",
  description: "Keeps the owner's records.",
  instructions: "Keep the original wording.\n\nAsk before deleting.\n",
  memory: "- The archive starts in 2024.\n",
  provider: "openai",
  model: "gpt-4.1",
});

const externalSoul =
  '---\nversion: 1\nname: "Edited outside Crumble"\ndescription: "An external description"\n---\n# Standing instructions\n\nPreserve this formatting.\n';

const legacyStore = () => {
  const directory = makeDirectory();
  const store = open(directory);
  const agent = store.createAgent(input);
  const chat = store.run(
    Effect.flatMap(ConversationRepository, (repository) =>
      repository.create({ agentId: agent.id, title: "Bot chat", chat: true }),
    ),
  );
  close(store);
  const db = new Database(join(directory, "store.sqlite"));
  try {
    db.run(
      `UPDATE agents SET profile_migrated = 0, name = ?, description = ?, instructions = ?, memory = ?, avatar = ? WHERE id = ?`,
      [
        input.name,
        input.description,
        input.instructions,
        input.memory!,
        JSON.stringify(agent.avatar),
        agent.id,
      ],
    );
  } finally {
    db.close();
  }
  const profile = join(directory, "profiles", agent.id);
  rmSync(profile, { recursive: true, force: true });
  return { directory, profile, agent, chat };
};

afterEach(() => {
  for (const store of stores) close(store);
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("agent profile repository integration", () => {
  test.each([false, true])(
    "migrates a legacy avatar with profileMigrated=%s and clears its marker",
    (migrated) => {
      const { directory, profile, agent } = legacyStore();
      if (migrated) {
        mkdirSync(profile);
        writeFileSync(join(profile, "SOUL.md"), externalSoul);
        writeFileSync(join(profile, "MEMORY.md"), "External memory");
        const db = new Database(join(directory, "store.sqlite"));
        db.run("UPDATE agents SET profile_migrated = 1 WHERE id = ?", [
          agent.id,
        ]);
        db.close();
      }
      const store = open(directory);
      expect(store.getAgent(agent.id)?.avatar).toEqual(agent.avatar);
      expect(
        JSON.parse(readFileSync(join(profile, "avatar.json"), "utf8")),
      ).toEqual(agent.avatar);
      const db = new Database(join(directory, "store.sqlite"));
      expect(
        db
          .query("SELECT avatar, profile_migrated FROM agents WHERE id = ?")
          .get(agent.id),
      ).toEqual({ avatar: "", profile_migrated: 1 });
      db.close();
      if (migrated)
        expect(store.getAgent(agent.id)?.memory).toBe("External memory");
    },
  );

  test.each(["matching", "conflicting", "malformed"])(
    "restart with a %s avatar file preserves legacy data until verified",
    (state) => {
      const { directory, profile, agent } = legacyStore();
      mkdirSync(profile);
      writeFileSync(join(profile, "SOUL.md"), externalSoul);
      writeFileSync(join(profile, "MEMORY.md"), "External memory");
      const text =
        state === "malformed"
          ? "{"
          : JSON.stringify({
              ...agent.avatar,
              color: state === "conflicting" ? "#123456" : agent.avatar.color,
            });
      writeFileSync(join(profile, "avatar.json"), text);
      const db = new Database(join(directory, "store.sqlite"));
      try {
        db.run("UPDATE agents SET profile_migrated = 1 WHERE id = ?", [
          agent.id,
        ]);
        if (state === "matching") {
          expect(open(directory).getAgent(agent.id)?.avatar).toEqual(
            agent.avatar,
          );
          expect(
            db.query("SELECT avatar FROM agents WHERE id = ?").get(agent.id),
          ).toEqual({ avatar: "" });
        } else {
          expect(() => open(directory)).toThrow();
          expect(
            db.query("SELECT avatar FROM agents WHERE id = ?").get(agent.id),
          ).toEqual({ avatar: JSON.stringify(agent.avatar) });
        }
        expect(readFileSync(join(profile, "avatar.json"), "utf8")).toBe(text);
      } finally {
        db.close();
      }
    },
  );

  test.each(["missing", "malformed"])(
    "never repopulates a %s avatar after cutover",
    (state) => {
      const directory = makeDirectory();
      const store = open(directory);
      const agent = store.createAgent(input);
      close(store);
      const path = join(directory, "profiles", agent.id, "avatar.json");
      if (state === "missing") rmSync(path);
      else writeFileSync(path, "{");
      const reopened = open(directory);
      expect(() => reopened.getAgent(agent.id)).toThrow();
      expect(() =>
        reopened.updateAgent(agent.id, { name: "Rejected" }),
      ).toThrow();
      if (state === "missing") expect(existsSync(path)).toBe(false);
      else expect(readFileSync(path, "utf8")).toBe("{");
    },
  );

  test("migrates a legacy bot without changing its identity or chat", () => {
    const { directory, profile, agent, chat } = legacyStore();
    const store = open(directory);

    expect(store.getAgent(agent.id)).toEqual(agent);
    expect(store.getConversation(chat.id)).toEqual(chat);
    expect(
      store.run(
        Effect.flatMap(ConversationRepository, (repository) =>
          repository.chatOf(agent.id),
        ),
      ),
    ).toEqual(chat);
    expect(
      store.run(
        Effect.flatMap(AgentRepository, (repository) => repository.list),
      ),
    ).toEqual([agent]);
    const soul = readFileSync(join(profile, "SOUL.md"), "utf8");
    expect(soul).toContain(`name: ${JSON.stringify(input.name)}`);
    expect(soul).toContain(`description: ${JSON.stringify(input.description)}`);
    expect(soul.endsWith(input.instructions)).toBe(true);
    expect(readFileSync(join(profile, "MEMORY.md"), "utf8")).toBe(
      input.memory!,
    );

    const patch = {
      name: "Updated archivist",
      description: "An updated description",
      instructions: "New standing instructions.\n",
      memory: "- A new fact.\n",
    };
    expect(store.updateAgent(agent.id, patch)).toMatchObject(patch);
    close(store);

    const reopened = open(directory);
    expect(reopened.getAgent(agent.id)).toMatchObject({
      id: agent.id,
      ...patch,
    });
    expect(reopened.getConversation(chat.id)).toEqual(chat);
    expect(readFileSync(join(profile, "SOUL.md"), "utf8")).toContain(
      patch.instructions,
    );
    expect(readFileSync(join(profile, "MEMORY.md"), "utf8")).toBe(patch.memory);
  });

  test("reads external profile edits without replacing them on restart", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const agent = store.createAgent(input);
    const profile = join(directory, "profiles", agent.id);
    writeFileSync(join(profile, "SOUL.md"), externalSoul);
    writeFileSync(join(profile, "MEMORY.md"), "An externally recorded fact.\n");

    const expected = {
      name: "Edited outside Crumble",
      description: "An external description",
      instructions: "# Standing instructions\n\nPreserve this formatting.\n",
      memory: "An externally recorded fact.\n",
    };
    expect(store.getAgent(agent.id)).toMatchObject(expected);
    close(store);

    const reopened = open(directory);
    expect(reopened.getAgent(agent.id)).toMatchObject(expected);
    expect(readFileSync(join(profile, "SOUL.md"), "utf8")).toBe(externalSoul);
    expect(
      reopened.run(
        Effect.flatMap(AgentRepository, (repository) => repository.list),
      ),
    ).toMatchObject([{ id: agent.id, ...expected }]);
  });

  test("writes memory without rewriting an externally edited soul", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const agent = store.createAgent(input);
    const profile = join(directory, "profiles", agent.id);
    writeFileSync(join(profile, "SOUL.md"), externalSoul);

    store.run(
      Effect.flatMap(AgentRepository, (repository) =>
        repository.setMemory(agent.id, "A fact learned by the bot.\n"),
      ),
    );

    expect(readFileSync(join(profile, "SOUL.md"), "utf8")).toBe(externalSoul);
    expect(readFileSync(join(profile, "MEMORY.md"), "utf8")).toBe(
      "A fact learned by the bot.\n",
    );
    expect(store.getAgent(agent.id)).toMatchObject({
      name: "Edited outside Crumble",
      memory: "A fact learned by the bot.\n",
    });
  });

  test("updates host settings without rewriting either profile file", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const agent = store.createAgent(input);
    const profile = join(directory, "profiles", agent.id);
    const memory = "External memory, including trailing whitespace.  \n";
    writeFileSync(join(profile, "SOUL.md"), externalSoul);
    writeFileSync(join(profile, "MEMORY.md"), memory);

    const patch = {
      enabled: false,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    };
    expect(store.updateAgent(agent.id, patch)).toMatchObject(patch);
    expect(readFileSync(join(profile, "SOUL.md"), "utf8")).toBe(externalSoul);
    expect(readFileSync(join(profile, "MEMORY.md"), "utf8")).toBe(memory);
    close(store);
    expect(open(directory).getAgent(agent.id)).toMatchObject({
      ...patch,
      name: "Edited outside Crumble",
      memory,
    });
  });

  for (const conflict of ["incomplete", "mismatched"] as const) {
    test(`retains the legacy row when an existing profile is ${conflict}`, () => {
      const { directory, profile, agent, chat } = legacyStore();
      mkdirSync(profile);
      writeFileSync(join(profile, "SOUL.md"), externalSoul);
      if (conflict === "mismatched") {
        writeFileSync(join(profile, "MEMORY.md"), input.memory!);
      }
      const db = new Database(join(directory, "store.sqlite"));
      try {
        const original = db
          .query("SELECT * FROM agents WHERE id = ?")
          .get(agent.id);
        expect(() => open(directory)).toThrow();
        expect(
          db.query("SELECT * FROM agents WHERE id = ?").get(agent.id),
        ).toEqual(original);
        expect(
          db
            .query("SELECT agent_id FROM conversations WHERE id = ?")
            .get(chat.id),
        ).toEqual({ agent_id: agent.id });
        expect(readFileSync(join(profile, "SOUL.md"), "utf8")).toBe(
          externalSoul,
        );
        expect(existsSync(join(profile, "avatar.json"))).toBe(false);
        expect(existsSync(join(profile, "MEMORY.md"))).toBe(
          conflict === "mismatched",
        );
      } finally {
        db.close();
      }

      rmSync(profile, { recursive: true });
      expect(open(directory).getAgent(agent.id)).toEqual(agent);
    });
  }
});
