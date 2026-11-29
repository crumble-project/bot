import { describe, expect, test } from "bun:test";
import { searchMemoryNote } from "./memory-tool";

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
