import { expect, test } from "bun:test";
import { TurnEnds } from "./turn-end";

test("an ended turn is consumed once, only by the conversation that ended it", () => {
  const ends = new TurnEnds();

  ends.mark("bot:2", "op1");

  expect(ends.consume("bot:1", "op1")).toBe(false);
  expect(ends.consume("bot:2", "op1")).toBe(true);
  expect(ends.consume("bot:2", "op1")).toBe(false);
});
