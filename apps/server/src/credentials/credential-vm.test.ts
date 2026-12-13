import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import {
  VM_FIRST_BOOT_MS,
  VM_TESTS,
  vmDataDir,
  vmTemplate,
} from "../../test/fixtures/workspace-backends";
import { GUEST_CA_BUNDLE, GUEST_CA_PATH } from "../../workspace-image/guest";
import { guestTrustEnv } from "../shared/guest-env";
import { MicrosandboxWorkspaces } from "../workspaces/microsandbox-workspaces";
import { credentialAuthoritiesAccess } from "./credential-authority";
import { credentialInterception } from "./credential-interception";
import { credentialProxy } from "./credential-proxy";
import { credentialsAccess } from "./credentials";

describe.skipIf(!VM_TESTS)("credentials in a workspace", () => {
  const value = "vm-credential-value-0123456789";
  const dir = mkdtempSync(join(tmpdir(), "crumble-credential-vm-"));
  const store = new Store(dir);
  const agentInput = {
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    tools: ["coding"],
    mcpServers: [],
    delegates: [],
  };
  const bot = store.createAgent({ ...agentInput, name: "bot" });
  const upstreamAgent = store.createAgent({ ...agentInput, name: "upstream" });
  const authorities = credentialAuthoritiesAccess(store.runtime);
  const credentials = credentialsAccess(store.runtime);
  const seen: Array<string> = [];

  const upstream = tls.createServer(
    {
      SNICallback: (name, done) =>
        authorities
          .context(upstreamAgent.id, name)
          .then((context) => done(null, context), done),
    },
    (socket) => {
      let head = "";

      socket.on("data", (data: Buffer) => {
        head += data.toString("latin1");

        if (!head.includes("\r\n\r\n")) return;

        const authorization =
          /^authorization: (.*)$/im.exec(head)?.[1]?.trim() ?? "";

        seen.push(authorization);
        socket.end(
          `HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok`,
        );
      });
    },
  );

  let workspaces: MicrosandboxWorkspaces;

  beforeAll(async () => {
    await credentials.save(bot.id, "ECHO_TOKEN", {
      hosts: ["example.com"],
      secret: { value },
    });
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));

    const upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = credentialProxy({
      agentId: bot.id,
      authorities,
      grants: () => credentials.grants(bot.id),
      value: (name, target) => credentials.value(bot.id, name, target),
      recordUse: (name, use) => credentials.recordUse(bot.id, name, use),
      lookup: async () => ["127.0.0.1"],
      isPublicAddress: () => true,
      upstreamCa: await authorities.certificate(upstreamAgent.id),
    });

    workspaces = new MicrosandboxWorkspaces(vmTemplate(), {
      namePrefix: `crumble-credential-test-${process.pid}`,
      size: () => ({ cpus: 2, memoryMib: 4096 }),
      dataDir: vmDataDir(),
      guest: credentialInterception(store.runtime).guest,
      intercept: () => ({
        wants: (host) => host === "example.com",
        handle: (client, host) => proxy.handle(client, host, upstreamPort),
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await Effect.runPromise(workspaces.close());
    await Effect.runPromise(workspaces.remove(bot.id));
    upstream.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test(
    "a request with the placeholder reaches the host with the value, over TLS the guest trusts",
    async () => {
      const placeholder = store.agentCredentialPlaceholders(bot.id)[
        "ECHO_TOKEN"
      ]!;
      const env = workspaces.env(bot.id, {
        ECHO_TOKEN: placeholder,
        ...guestTrustEnv(GUEST_CA_BUNDLE, GUEST_CA_PATH),
      });

      let output = "";
      const result = await env.exec(
        'curl -sS --fail https://example.com/check -H "authorization: Bearer $ECHO_TOKEN"',
        { onOutput: (text) => (output += text) },
        BACKGROUND_CONTEXT,
      );

      expect(result.ok && result.value.exitCode).toBe(0);
      expect(output.trim()).toBe("ok");
      expect(seen).toEqual([`Bearer ${value}`]);
    },
    VM_FIRST_BOOT_MS,
  );
});
