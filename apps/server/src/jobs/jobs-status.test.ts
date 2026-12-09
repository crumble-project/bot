import { expect } from "bun:test";
import { axonTest as test } from "../../test/support/axon-runtime";
import { open, until } from "../../test/support/jobs";

test("a job waiting for the screen reports as working", async () => {
  const { gates, say, lastToolResult } = await open("desktop");

  await say("start a");
  await until(() => gates.started.includes("a"));
  await say("start b");
  await say("status b");

  expect(await lastToolResult()).toBe("b: working");
  gates.release("a");
  await until(() => gates.started.includes("b"));
  gates.release("b");
});
