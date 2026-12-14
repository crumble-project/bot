import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_COLOR,
  DEFAULT_EYE_COLOR,
  examples,
  materialIds,
} from "../shared/mascot";
import { avatarDefinitionSchema as persistedAvatarSchema } from "../shared/avatar-definition";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";
import {
  avatarDefinitionSchema,
  defaultAvatarDefinition,
} from "../contract/avatar";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const make = () => {
  const dir = mkdtempSync(join(tmpdir(), "avatar-store-"));
  dirs.push(dir);

  return dir;
};

const input = agentInput.parse({ name: "Avatar" });
const custom = { definition: examples[0]!, color: "#123abc", eyeColor: "#fed" };

describe("portable bot avatars", () => {
  test.each(materialIds)(
    "accepts and persists the %s material across reopen",
    (material) => {
      const avatar = { ...custom, material };
      expect(avatarDefinitionSchema.parse(avatar)).toEqual(avatar);
      expect(persistedAvatarSchema.parse(avatar)).toEqual(avatar);
      const dir = make();
      const store = new Store(dir);
      const bot = store.createAgent({ ...input, avatar });
      store.close();
      const reopened = new Store(dir);
      try {
        expect(reopened.getAgent(bot.id)?.avatar).toEqual(avatar);
      } finally {
        reopened.close();
      }
    },
  );

  test("rejects unknown materials at API and persistence boundaries", () => {
    const avatar = { ...custom, material: "unknown" };
    expect(avatarDefinitionSchema.safeParse(avatar).success).toBe(false);
    expect(persistedAvatarSchema.safeParse(avatar).success).toBe(false);
  });
  test("selects valid library gallery defaults deterministically from bot IDs", () => {
    const selected = new Set<string>();

    for (const id of [
      "",
      "crumble",
      "🤖",
      ...Array.from({ length: 30 }, (_, i) => `bot-${i}`),
    ]) {
      const look = defaultAvatarDefinition(id);
      expect(defaultAvatarDefinition(id)).toEqual(look);
      expect(examples).toContainEqual(look.definition);
      expect(look.color).toBe(DEFAULT_COLOR);
      expect(look.eyeColor).toBe(DEFAULT_EYE_COLOR);
      expect(avatarDefinitionSchema.safeParse(look).success).toBe(true);
      selected.add(look.definition.id);
    }

    expect(selected.size).toBeGreaterThan(1);
  });

  test("rejects invalid geometry, markup, empty paths, extra fields and colors", () => {
    expect(avatarDefinitionSchema.safeParse(custom).success).toBe(true);

    for (const definition of [
      { ...custom.definition, body: { path: "" } },
      { ...custom.definition, body: { path: "<script>alert(1)</script>" } },
      { ...custom.definition, body: { path: "M0 0H100V100H0Z" } },
      { ...custom.definition, eyes: { x: 0, y: 0, spacing: 16, scale: 1 } },
      { ...custom.definition, onclick: "bad" },
    ])
      expect(
        avatarDefinitionSchema.safeParse({ ...custom, definition }).success,
      ).toBe(false);

    for (const color of ["red", "#12", "url(javascript:bad)", "#12345678"])
      expect(
        avatarDefinitionSchema.safeParse({ ...custom, color }).success,
      ).toBe(false);

    const outside = avatarDefinitionSchema.safeParse({
      ...custom,
      definition: {
        ...custom.definition,
        eyes: { x: 0, y: 0, spacing: 16, scale: 1 },
      },
    });

    expect(outside.success).toBe(false);

    if (!outside.success)
      expect(outside.error.message).toContain("eyes must sit inside the body");
  });

  test("persists canonical avatars across creates, copies, partial updates and reopen", () => {
    const dir = make();
    const first = new Store(dir);
    const bot = first.createAgent(input);
    expect(bot.avatar).toEqual(defaultAvatarDefinition(bot.id));
    const imported = first.createAgent({ ...input, avatar: custom });
    expect(imported.avatar).toEqual(custom);
    first.updateAgent(bot.id, { avatar: custom });
    expect(
      first.updateAgent(bot.id, { name: "Partial update" })?.avatar,
    ).toEqual(custom);
    const copy = first.duplicateAgent(bot.id)!;
    expect(copy.avatar).toEqual(custom);
    first.close();
    const reopened = new Store(dir);
    expect(reopened.getAgent(bot.id)?.avatar).toEqual(custom);
    expect(reopened.getAgent(copy.id)?.avatar).toEqual(custom);
    expect(reopened.getAgent(imported.id)?.avatar).toEqual(custom);
    expect(() =>
      reopened.updateAgent(bot.id, { avatar: { ...custom, eyeColor: "bad" } }),
    ).toThrow();
    expect(reopened.getAgent(bot.id)?.avatar).toEqual(custom);
    reopened.close();
  });

  test("keeps the material when a patch leaves it out, and copies it", () => {
    const store = new Store(make());
    const bot = store.createAgent({ ...input, avatar: custom });
    expect(bot.avatar.material).toBeUndefined();

    store.updateAgent(bot.id, { avatar: { ...custom, material: "fluffy" } });
    const recolored = { ...custom, color: "#456def" };
    expect(store.updateAgent(bot.id, { avatar: recolored })?.avatar).toEqual({
      ...recolored,
      material: "fluffy",
    });
    expect(store.duplicateAgent(bot.id)?.avatar.material).toBe("fluffy");

    expect(
      store.updateAgent(bot.id, { avatar: { ...custom, material: "flat" } })
        ?.avatar.material,
    ).toBe("flat");
    store.close();
  });
});
