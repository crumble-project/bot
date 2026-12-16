// Only the guest protocol operations used by guest-relay.test.ts. Run the
// two fixed shell commands in the same isolated child environment as Axon.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";

const TOOLS = ["bash", "edit", "read", "write"];

const Call = z.object({
  tool: z.string(),
  arguments: z.object({
    path: z.string().optional(),
    command: z.string().optional(),
  }),
});
const Frame = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.unknown(),
});

function call({ tool, arguments: args }: z.infer<typeof Call>): string {
  if (tool === "read" && args.path && /^[a-z]+\.txt$/.test(args.path)) {
    return readFileSync(args.path, "utf8");
  }
  if (
    tool === "bash" &&
    (args.command === "env" ||
      args.command === "echo written > out.txt && cat out.txt")
  ) {
    return execFileSync("/bin/sh", ["-c", args.command], { encoding: "utf8" });
  }
  throw new Error(`Unsupported guest fixture call: ${tool}`);
}

function answer({ id, method, params }: z.infer<typeof Frame>) {
  if (method === "hello") {
    return { id, result: { version: 1, tools: TOOLS } };
  }
  if (method === "call") {
    try {
      const text = call(Call.parse(params));
      return { id, result: { content: [{ type: "text", text }] } };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return {
        id,
        result: { content: [{ type: "text", text }], is_error: true },
      };
    }
  }
  return { id, error: { code: "unknown_method", message: method } };
}

for await (const line of createInterface({ input: process.stdin })) {
  process.stdout.write(
    `${JSON.stringify(answer(Frame.parse(JSON.parse(line))))}\n`,
  );
}
