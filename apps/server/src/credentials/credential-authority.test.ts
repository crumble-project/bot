import "@better-auth/passkey";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { Store } from "../../test/support/store";
import {
  credentialAuthoritiesAccess,
  serialNumber,
} from "./credential-authority";

test("a client that trusts the authority accepts a host certificate issued after the passkey library loaded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crumble-credential-authority-"));
  const store = new Store(dir);

  const bot = store.createAgent({
    name: "bot",
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    tools: [],
    mcpServers: [],
    delegates: [],
  });

  const authorities = credentialAuthoritiesAccess(store.runtime);

  const authority = await authorities.certificate(bot.id);

  const server = tls.createServer({
    SNICallback: (name, done) =>
      authorities
        .context(bot.id, name)
        .then((context) => done(null, context), done),
  });

  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );

    const authorized = await new Promise<boolean>((resolve, reject) => {
      const client = tls.connect(
        {
          port: (server.address() as AddressInfo).port,
          host: "127.0.0.1",
          servername: "api.example.com",
          ca: [authority],
        },
        () => {
          resolve(client.authorized);
          client.destroy();
        },
      );

      client.on("error", reject);
    });

    expect(authorized).toBe(true);
  } finally {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("serialNumber", () => {
  test("encodes a positive DER integer without a leading zero byte", () => {
    for (const [first, encoded] of [
      [0x00, 0x40],
      [0x7f, 0x7f],
      [0x80, 0x40],
      [0xff, 0x7f],
    ] as const) {
      const bytes = new Uint8Array(16).fill(0x22);
      bytes[0] = first;

      const der = new Uint8Array(serialNumber(bytes).toBER(false));

      expect([...der]).toEqual([0x02, 16, encoded, ...Array(15).fill(0x22)]);
    }
  });
});
