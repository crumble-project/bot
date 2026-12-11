import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  MAX_SKILL_INDEX_CHARS,
  MAX_SKILL_HEADER_BYTES,
  MAX_WORKSPACE_SKILLS,
  readWorkspaceSkills,
} from "./workspace-skills";
import { chatWorkspaceSection } from "./workspace-notes";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "crumble-workspace-skills-"));
  directories.push(dir);
  const env = new NodeExecutionEnv({ cwd: dir, shellEnv: { HOME: dir } });
  return {
    dir,
    env,
    write: (folder: string, source: string, defaults = false) =>
      Bun.write(
        join(dir, defaults ? "defaults" : ".agents/skills", folder, "SKILL.md"),
        source,
      ),
    read: () =>
      readWorkspaceSkills(env, BACKGROUND_CONTEXT, [
        join(dir, ".agents/skills"),
        join(dir, "defaults"),
      ]),
  };
}

const markdown = (name: string, description = "Do the task") =>
  `---\nname: ${name}\ndescription: ${description}\n---\nInstructions must not appear in the index.`;

test.each([
  ["missing header", "No header"],
  ["malformed YAML", "---\nname: [broken\ndescription: task\n---\nBody"],
  [
    "invalid header fields",
    "---\nname: Task\ndescription: [not, a, string]\n---\nBody",
  ],
  ["unclosed header", "---\nname: Task\ndescription: Task\nBody"],
])(
  "omits a skill with %s without hiding valid skills",
  async (_name, source) => {
    const ws = workspace();
    await ws.write("bad", source);
    await ws.write("valid", markdown("Valid", "Valid description"));
    const index = await ws.read();
    expect(index).toContain("- Valid: Valid description");
    expect(index).not.toContain("Instructions must not appear");
    expect(index).toContain("Skill list incomplete");
  },
);

test("an own skill wins a name clash with a default using YAML block descriptions", async () => {
  const ws = workspace();
  await ws.write(
    "own",
    markdown("Research", ">-\n  Own folded\n  description"),
  );
  await ws.write("common", markdown("research", "Default description"), true);
  const index = await ws.read();
  expect(index).toContain("- Research: Own folded description");
  expect(index).toContain(join(ws.dir, ".agents/skills/own/SKILL.md"));
  expect(index).not.toContain("Default description");
  expect(index).not.toContain("defaults/common/SKILL.md");
});

test("missing skill directories do not prevent a prompt", async () => {
  expect(await workspace().read()).toContain("No skills listed.");
});

test("an unavailable skill directory does not hide the other directory", async () => {
  const ws = workspace();
  await Bun.write(join(ws.dir, ".agents/skills"), "not a directory");
  await ws.write("common", markdown("Default"), true);
  const index = await ws.read();
  expect(index).toContain("- Default: Do the task");
  expect(index).toContain("Skill list incomplete");
});

test.each(["stopped", "missing environment"])(
  "a workspace with %s does not list host skills",
  async (state) => {
    const ws = workspace();
    await ws.write("private", markdown("Private", "Must not be loaded"));
    const render = chatWorkspaceSection(() => state !== "stopped").render!;
    const text = await render(
      {
        env: state === "stopped" ? ws.env : undefined,
      } as unknown as Parameters<typeof render>[0],
      BACKGROUND_CONTEXT,
    );
    expect(text).toContain("skill list is not loaded");
    expect(text).not.toContain("Must not be loaded");
  },
);

test("skills with large instruction bodies are listed when frontmatter fits", async () => {
  const ws = workspace();
  await ws.write(
    "large",
    markdown("Large") + "x".repeat(MAX_SKILL_HEADER_BYTES * 2),
  );
  const index = await ws.read();
  expect(index).toContain("- Large: Do the task");
  expect(index).not.toContain("Skill list incomplete");
});

test("frontmatter beyond the bounded prefix is omitted", async () => {
  const ws = workspace();
  await ws.write(
    "large-header",
    `---\n# ${"x".repeat(MAX_SKILL_HEADER_BYTES)}\nname: Hidden\ndescription: Hidden\n---\nBody`,
  );
  const index = await ws.read();
  expect(index).not.toContain("- Hidden:");
  expect(index).toContain("Skill list incomplete");
});

test("long skill directories produce a bounded index with an omission notice", async () => {
  const ws = workspace();
  await Promise.all(
    Array.from({ length: MAX_WORKSPACE_SKILLS + 20 }, (_, i) =>
      ws.write(`task-${i}`, markdown(`Task-${i}`, "d".repeat(500))),
    ),
  );
  const index = await ws.read();
  expect(index.length).toBeLessThanOrEqual(MAX_SKILL_INDEX_CHARS);
  expect(index).toContain("- Task-");
  expect(index).toContain("Skill list incomplete");
  expect(index.match(/^- Task-/gm)!.length).toBeLessThan(MAX_WORKSPACE_SKILLS);
});
