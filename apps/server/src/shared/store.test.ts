import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Store } from "../../test/support/store";
import { ConversationRepository } from "../bot-store/conversation-repository";
import { SettingsRepository } from "./settings-repository";

const dirs: string[] = [];

const make = () => {
  const d = mkdtempSync(join(tmpdir(), "bot-store-"));
  dirs.push(d);

  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const input = {
  name: "Test",
  description: "",
  instructions: "hello",
  provider: "openai" as const,
  model: "gpt-4.1",
  tools: ["memory"],
  skills: [],
  mcpServers: [],
  delegates: [],
};

function restoreLegacyProfile(
  dir: string,
  db: Database,
  agent: {
    id: string;
    name: string;
    description: string;
    instructions: string;
    avatar: unknown;
  },
) {
  db.query(
    "UPDATE agents SET name = ?, description = ?, instructions = ?, avatar = ? WHERE id = ?",
  ).run(
    agent.name,
    agent.description,
    agent.instructions,
    JSON.stringify(agent.avatar),
    agent.id,
  );
  rmSync(join(dir, "profiles", agent.id), { recursive: true });
}

describe("Store", () => {
  test("preserves existing call requests when adding Station tables", () => {
    const dir = make();
    const first = new Store(dir);
    const agent = first.createAgent(input);
    first.close();

    const db = new Database(join(dir, "store.sqlite"));
    db.run(`DROP TABLE station_cursors;
      DROP TABLE station_deliveries;
      DROP TABLE station_jobs;
      DELETE FROM __drizzle_migrations WHERE name LIKE '%_station_jobs'`);
    const request = db
      .query(
        `INSERT INTO call_requests
          (id, agent_id, number, callee, goal, opening, status, call_id, requested_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        "existing-request",
        agent.id,
        "+15555550123",
        "Existing callee",
        "Keep this request",
        "Hello",
        "approved",
        "existing-call",
        "2026-12-09T12:00:00.000Z",
      );
    db.close();

    const reopened = new Store(dir);
    const migrated = new Database(join(dir, "store.sqlite"));
    try {
      expect(migrated.query("SELECT * FROM call_requests").all()).toEqual([
        request,
      ]);
      expect(
        migrated
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'call_requests' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "call_requests_by_agent" },
        { name: "call_requests_by_call" },
      ]);
      migrated.run(
        "INSERT INTO station_cursors (owner, after) VALUES ('owner', 42)",
      );
      expect(migrated.query("SELECT * FROM station_cursors").get()).toEqual({
        owner: "owner",
        after: 42,
      });
    } finally {
      migrated.close();
      reopened.close();
    }
  });

  test("keeps a paused bot and its settings when the enabled flag is removed", () => {
    const dir = make();
    const first = new Store(dir);
    const agent = first.createAgent(input);
    first.close();

    const db = new Database(join(dir, "store.sqlite"));
    db.run(`ALTER TABLE agents ADD COLUMN enabled integer NOT NULL DEFAULT 1;
      UPDATE agents SET enabled = 0;
      DELETE FROM __drizzle_migrations WHERE name LIKE '%_remove_bot_enabled'`);
    db.close();

    const reopened = new Store(dir);
    try {
      expect(reopened.getAgent(agent.id)).toEqual(agent);
    } finally {
      reopened.close();
    }
  });

  test("upgrades skill provenance without changing existing skills", () => {
    const dir = make();
    const first = new Store(dir);
    const agent = first.createAgent(input);

    const skill = first.createSkill({
      agentId: agent.id,
      name: "Existing",
      description: "Before copies",
      instructions: "Keep this",
      documents: [{ path: "references/a.md", content: "Keep this too" }],
    });

    first.close();
    const db = new Database(join(dir, "store.sqlite"));
    restoreLegacyProfile(dir, db, agent);

    db.query(
      "UPDATE skills SET name = ?, description = ?, instructions = ? WHERE id = ?",
    ).run(skill.name, skill.description, skill.instructions, skill.id);
    for (const document of skill.documents) {
      db.query(
        "INSERT INTO skill_documents(skill_id,path,content) VALUES (?, ?, ?)",
      ).run(skill.id, document.path, document.content);
    }
    db.run(
      `DROP TABLE rejected_relay_events;
      ALTER TABLE event_sources DROP COLUMN signature_scheme;
      ALTER TABLE event_sources DROP COLUMN rejected_count;
      DROP TABLE rescue_artifacts;
      DROP TABLE rescue_tasks;
      DROP TABLE rescue_connections;
      DROP TABLE deleted_library_files;
      DROP TABLE library_files;
      DROP TABLE station_cursors;
      DROP TABLE station_deliveries;
      DROP TABLE station_jobs;
      DROP TABLE relayed_job_questions;
      DROP TABLE delegation_receipts;
      DROP TABLE bot_message_requests;
      ALTER TABLE conversations DROP COLUMN chat;
      ALTER TABLE agents DROP COLUMN memory;
      ALTER TABLE agents DROP COLUMN profile_migrated;
      ALTER TABLE agents ADD COLUMN skills text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN delegates text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN shared_memory integer NOT NULL DEFAULT 0;
      ALTER TABLE agents ADD COLUMN shared_skills text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN review_model text;
      ALTER TABLE agents ADD COLUMN review text;
      ALTER TABLE agents ADD COLUMN enabled integer NOT NULL DEFAULT 1;
      DROP TABLE call_requests;
      ALTER TABLE skills ADD COLUMN state text NOT NULL DEFAULT 'active';
      ALTER TABLE skills ADD COLUMN origin text;
      CREATE TABLE review_results (execution_id text PRIMARY KEY, agent_id text NOT NULL, change_ids text NOT NULL, created_at text NOT NULL);
      CREATE TABLE pending_reviews (execution_id text PRIMARY KEY, agent_id text NOT NULL, conversation_id text NOT NULL, created_at text NOT NULL);
      CREATE TABLE review_counters (agent_id text PRIMARY KEY, skill_rounds integer NOT NULL DEFAULT 0, memory_rounds integer NOT NULL DEFAULT 0);
      CREATE TABLE skill_updates (skill_id text PRIMARY KEY, "commit" text NOT NULL, digest text, checked_at text NOT NULL);
      DELETE FROM __drizzle_migrations WHERE name >= '20261102093803_skill_copy_provenance'`,
    );
    db.close();
    const reopened = new Store(dir);

    expect(reopened.getSkill(skill.id)).toEqual(skill);
    reopened.close();
  });

  test("persists agents and cascades dependent records after reopen", () => {
    const dir = make();
    const first = new Store(dir);
    const agent = first.createAgent(input);

    const convo = first.createConversation({
      agentId: agent.id,
      title: "Chat",
    });

    first.updateAgent(agent.id, { memory: "- fact" });
    first.close();
    const reopened = new Store(dir);
    expect(reopened.getAgent(agent.id)?.name).toBe("Test");
    expect(reopened.getAgent(agent.id)?.memory).toBe("- fact");
    expect(reopened.listConversations(agent.id).map(({ id }) => id)).toEqual([
      convo.id,
    ]);
    expect(reopened.deleteAgent(agent.id)).toBe(true);
    expect(reopened.getConversation(convo.id)).toBeNull();
    reopened.close();
  });

  test("encrypts credentials and round trips settings", () => {
    const dir = make();
    const store = new Store(dir);
    store.setCredential("openai", "super-secret");
    expect(store.getCredential("openai")).toBe("super-secret");
    store.setSetting("flags", { enabled: true });
    expect(store.getSetting("flags")).toEqual({ enabled: true });
    store.close();
    const reopened = new Store(dir);
    expect(reopened.getCredential("openai")).toBe("super-secret");
    expect(reopened.getSetting("flags")).toEqual({ enabled: true });
    reopened.close();
    expect(
      readdirSync(dir, { recursive: true, withFileTypes: true }).filter(
        (entry) =>
          entry.isFile() &&
          readFileSync(join(entry.parentPath, entry.name)).includes(
            "super-secret",
          ),
      ),
    ).toEqual([]);
  });

  test("supports schedules, idempotent executions, and MCP lifecycle", () => {
    const store = new Store(make());
    const agent = store.createAgent(input);

    const conversation = store.createConversation({
      agentId: agent.id,
      title: "Run",
    });

    const schedule = store.createSchedule(
      {
        agentId: agent.id,
        name: "Routine",
        kind: "prompt",
        command: null,
        timeoutSeconds: 600,
        notify: true,
        prompt: "go",
        cron: "0 * * * *",
        timezone: "UTC",
        runAt: null,
        eventSourceId: null,
        enabled: true,
      },
      undefined,
      agent.id,
    );

    expect(schedule.createdByAgentId).toBe(agent.id);
    expect(
      store.updateNextRunAt(schedule.id, "2026-01-01T00:00:00.000Z")?.nextRunAt,
    ).toBe("2026-01-01T00:00:00.000Z");

    const execution = store.createExecution({
      agentId: agent.id,
      conversationId: conversation.id,
      scheduleId: schedule.id,
      submissionId: null,
      requestId: "req-1",
      prompt: "go",
      status: "pending",
      error: null,
      replyTo: "assistant@example.com",
    });

    expect((execution as any).replyTo).toBe("assistant@example.com");

    expect(
      (store.updateExecution(execution.id, { replyTo: null } as any) as any)
        .replyTo,
    ).toBeNull();
    expect(store.getExecutionByRequest(conversation.id, "req-1")?.id).toBe(
      execution.id,
    );
    expect(() =>
      store.createExecution({
        agentId: agent.id,
        conversationId: conversation.id,
        scheduleId: schedule.id,
        submissionId: null,
        requestId: "req-1",
        prompt: "go",
        status: "pending",
        error: null,
      }),
    ).toThrow('Failed query: insert into "executions"');

    const server = store.createMCPServer({
      name: "Tools",
      url: "https://example.test/mcp",
      enabled: true,
    });

    expect(store.updateMCPServer(server.id, { enabled: false })?.enabled).toBe(
      false,
    );
    expect(store.deleteMCPServer(server.id)).toBe(true);
    store.close();
  });

  test("moves each bot's chat from the settings to its conversation", () => {
    const dir = make();
    const first = new Store(dir);
    const agent = first.createAgent(input);
    const chat = first.createConversation({ agentId: agent.id, title: "Chat" });
    const other = first.createConversation({ agentId: agent.id, title: "Job" });
    first.close();

    const db = new Database(join(dir, "store.sqlite"));
    restoreLegacyProfile(dir, db, agent);

    db.run(`DROP TABLE rejected_relay_events;
      ALTER TABLE event_sources DROP COLUMN signature_scheme;
      ALTER TABLE event_sources DROP COLUMN rejected_count;
      DROP TABLE rescue_artifacts;
      DROP TABLE rescue_tasks;
      DROP TABLE rescue_connections;
      DROP TABLE deleted_library_files;
      DROP TABLE library_files;
      DROP TABLE station_cursors;
      DROP TABLE station_deliveries;
      DROP TABLE station_jobs;
      DROP TABLE relayed_job_questions;
      DROP TABLE delegation_receipts;
      DROP TABLE bot_message_requests;
      ALTER TABLE conversations DROP COLUMN chat;
      ALTER TABLE agents DROP COLUMN memory;
      ALTER TABLE agents DROP COLUMN profile_migrated;
      ALTER TABLE agents ADD COLUMN skills text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN delegates text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN shared_memory integer NOT NULL DEFAULT 0;
      ALTER TABLE agents ADD COLUMN shared_skills text NOT NULL DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN review_model text;
      ALTER TABLE agents ADD COLUMN review text;
      ALTER TABLE agents ADD COLUMN enabled integer NOT NULL DEFAULT 1;
      DROP TABLE call_requests;
      ALTER TABLE skills ADD COLUMN state text NOT NULL DEFAULT 'active';
      ALTER TABLE skills ADD COLUMN copied_from_skill_id text;
      ALTER TABLE skills ADD COLUMN origin text;
      DELETE FROM __drizzle_migrations WHERE name >= '20261105191327_drop_unused_agent_columns'`);
    db.query("INSERT INTO settings (key, value) VALUES (?, ?)").run(
      `chat:${agent.id}`,
      JSON.stringify(chat.id),
    );
    db.close();

    const reopened = new Store(dir);

    expect(
      reopened.run(
        ConversationRepository.use((conversations) =>
          conversations.chatOf(agent.id),
        ),
      )?.id,
    ).toBe(chat.id);
    expect(other.id).not.toBe(chat.id);
    expect(
      reopened.run(
        SettingsRepository.use((settings) => settings.get(`chat:${agent.id}`)),
      ),
    ).toBeUndefined();
    reopened.close();
  });

  test("records skill and memory changes and reverts them one at a time", () => {
    const store = new Store(make());
    const agent = store.createAgent(input);

    const skill = store.createSkill(
      {
        agentId: agent.id,
        name: "Research",
        description: "",
        instructions: "Check sources",
        documents: [],
        createdBy: "bot",
        sourceExecutionId: "exec-1",
      },
      undefined,
      { actor: "bot", source: { executionId: "exec-1" } },
    );

    store.updateSkill(
      skill.id,
      { instructions: "Check primary sources" },
      { actor: "review", source: { executionId: "exec-2" } },
    );
    store.deleteSkill(skill.id);

    const changes = store.listChanges(agent.id);
    expect(
      changes.map((change) => [change.actor, change.target, change.action]),
    ).toEqual([
      ["owner", "skill", "delete"],
      ["review", "skill", "update"],
      ["bot", "skill", "create"],
    ]);
    expect(changes[1]!.source).toEqual({ executionId: "exec-2" });
    expect(store.listChanges(agent.id, { limit: 2 })).toHaveLength(2);
    expect(
      store.listChanges(agent.id, { limit: 2, before: changes[0]!.id }),
    ).toEqual(changes.slice(1));
    expect(store.listChanges(null)).toEqual([]);

    const undelete = store.revertChange(changes[0]!.id, { actor: "owner" });
    expect(undelete).toMatchObject({
      action: "revert",
      revertsId: changes[0]!.id,
      actor: "owner",
    });
    expect(store.getSkill(skill.id)).toMatchObject({
      instructions: "Check primary sources",
      createdBy: "bot",
      sourceExecutionId: "exec-1",
    });

    store.revertChange(changes[1]!.id, { actor: "owner" });
    expect(store.getSkill(skill.id)?.instructions).toBe("Check sources");

    store.revertChange(changes[2]!.id, { actor: "owner" });
    expect(store.getSkill(skill.id)).toBeNull();

    expect(store.revertChange("missing", { actor: "owner" })).toBeNull();
    expect(store.listChanges(agent.id)[0]).toMatchObject({
      action: "revert",
      target: "skill",
    });

    const kept = store.createSkill({
      agentId: agent.id,
      name: "Kept",
      description: "Keep me",
      instructions: "Whole package",
      documents: [{ path: "references/depth.md", content: "Depth" }],
      createdBy: "bot",
      sourceExecutionId: "exec-3",
      pinned: true,
    });

    const copy = store.duplicateAgent(agent.id)!;
    expect(store.listSkills(copy.id)).toHaveLength(1);
    expect(store.listSkills(copy.id)[0]).toMatchObject({
      name: "Kept",
      instructions: "Whole package",
      description: "Keep me",
      documents: [{ path: "references/depth.md", content: "Depth" }],
      createdBy: "bot",
      sourceExecutionId: null,
      pinned: true,
    });
    expect(store.listSkills(copy.id)[0]!.id).not.toBe(kept.id);
    store.close();
  });

  test("persists inference settings through updates and duplication", () => {
    const store = new Store(make());

    const agent = store.createAgent({
      ...input,
      inference: {
        thinkingLevel: "max",
        temperature: 0.2,
        maxOutputTokens: 400,
      },
    } as any);

    expect((agent as any).inference).toEqual({
      thinkingLevel: "max",
      temperature: 0.2,
      maxOutputTokens: 400,
    });

    const updated = store.updateAgent(agent.id, {
      inference: { thinkingLevel: "minimal" },
    } as any)!;

    expect((updated as any).inference).toEqual({ thinkingLevel: "minimal" });

    expect((store.duplicateAgent(agent.id) as any).inference).toEqual({
      thinkingLevel: "minimal",
    });
    store.close();
  });

  test("archives conversations by default and restores them", () => {
    const dir = make();
    const store = new Store(dir);
    const agent = store.createAgent(input);

    const conversation = store.createConversation({
      agentId: agent.id,
      title: "Archive me",
    });

    expect((conversation as any).archived).toBe(false);
    expect(store.archiveConversation(conversation.id)?.archived).toBe(true);
    expect(store.listConversations(agent.id)).toHaveLength(0);
    expect(store.listConversations(agent.id, true)).toHaveLength(1);
    store.close();
    const reopened = new Store(dir);

    expect((reopened.getConversation(conversation.id) as any)?.archived).toBe(
      true,
    );
    expect(reopened.restoreConversation(conversation.id)?.archived).toBe(false);
    expect(reopened.listConversations(agent.id)).toHaveLength(1);
    reopened.close();
  });
});
