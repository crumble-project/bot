import { describe, expect, test } from "bun:test";
import { serialNumber } from "./credential-authority";

describe("serialNumber", () => {
  test("produces a positive 16-byte hex serial without a leading zero or high bit", () => {
    for (const [first, encoded] of [
      [0x00, "40"],
      [0x7f, "7f"],
      [0x80, "40"],
      [0xff, "7f"],
    ] as const) {
      const bytes = new Uint8Array(16).fill(0x22);
      bytes[0] = first;

      expect(serialNumber(bytes)).toBe(`${encoded}${"22".repeat(15)}`);
    }
  });
});
