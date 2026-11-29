import { expect, test } from "bun:test";
import { fetchSomaUpstreams, SOMA_PROTOCOL_HEADER } from "./client";

function somaServer(protocol: string) {
  const sent: Array<string | null> = [];

  const fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get(SOMA_PROTOCOL_HEADER));

      return Response.json(
        { upstreams: ["chatgpt"] },
        { headers: { [SOMA_PROTOCOL_HEADER]: protocol } },
      );
    },
    { preconnect: globalThis.fetch.preconnect },
  );

  return {
    sent,
    connection: { baseUrl: "http://soma.test", token: "token", fetch },
  };
}

test("speaks Soma protocol 2", async () => {
  const server = somaServer("2");

  expect(await fetchSomaUpstreams(server.connection)).toEqual(["chatgpt"]);
  expect(server.sent).toEqual(["2"]);
});

test("a protocol 1 server is told to update", async () => {
  const server = somaServer("1");

  await expect(fetchSomaUpstreams(server.connection)).rejects.toThrow(
    'The Soma server speaks protocol "1", but Crumble speaks protocol 2. Update the Soma server.',
  );
});

test("a newer Soma server asks for a Crumble update", async () => {
  const server = somaServer("3");

  await expect(fetchSomaUpstreams(server.connection)).rejects.toThrow(
    "Update Crumble.",
  );
});
