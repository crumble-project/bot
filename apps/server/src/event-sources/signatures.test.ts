import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { SignatureScheme } from "../contract/event-sources";
import type { RelayEvent } from "./event-repository";
import { signingKey, verifySignature } from "./signatures";

const now = 1700000000000;
const timestamp = "1700000000";
const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const record = (
  body: Buffer,
  headers: Array<[string, string]>,
): RelayEvent => ({
  id: "event",
  sourceId: "source",
  receivedAt: "2026-01-01T00:00:00Z",
  method: "POST",
  query: "",
  body: body.toString("base64"),
  headers,
});

const signed = (scheme: SignatureScheme, body: Buffer, time = timestamp) => {
  const key =
    scheme === "standard-webhooks"
      ? Buffer.from(secret.slice(6), "base64")
      : secret;
  const prefix =
    scheme === "github"
      ? ""
      : scheme === "stripe"
        ? `${time}.`
        : `${id}.${time}.`;
  const mac = createHmac("sha256", key).update(prefix).update(body);
  const headers: Array<[string, string]> =
    scheme === "github"
      ? [["X-Hub-Signature-256", `sha256=${mac.digest("hex")}`]]
      : scheme === "stripe"
        ? [["Stripe-Signature", `t=${time},v1=${mac.digest("hex")}`]]
        : [
            ["webhook-id", id],
            ["webhook-timestamp", time],
            ["webhook-signature", `v1,${mac.digest("base64")}`],
          ];
  return record(body, headers);
};

test("GitHub's published Hello World vector", () => {
  const event = record(Buffer.from("Hello, World!"), [
    [
      "X-Hub-Signature-256",
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    ],
  ]);
  expect(
    verifySignature("github", "It's a Secret to Everybody", event, now),
  ).toBe(true);
  expect(verifySignature("github", "wrong", event, now)).toBe(false);
});

for (const scheme of ["github", "stripe", "standard-webhooks"] as const) {
  test(`${scheme} verifies exact whitespace, Unicode, binary, BOM, and empty bytes`, () => {
    for (const body of [
      Buffer.from(' {"a": "é🦊"}\r\n'),
      Buffer.from([0, 255, 128, 13, 10]),
      Buffer.from([239, 187, 191, 32]),
      Buffer.alloc(0),
    ]) {
      const event = signed(scheme, body);
      expect(verifySignature(scheme, secret, event, now)).toBe(true);
      expect(
        verifySignature(
          scheme,
          secret,
          {
            ...event,
            body: Buffer.concat([body, Buffer.from(" ")]).toString("base64"),
          },
          now,
        ),
      ).toBe(false);
      expect(
        verifySignature(
          scheme,
          secret,
          { ...event, body: `${event.body}!` },
          now,
        ),
      ).toBe(false);
      expect(
        verifySignature(scheme, secret, { ...event, headers: [] }, now),
      ).toBe(false);
      expect(verifySignature(scheme, "", event, now)).toBe(false);
      for (const header of event.headers) {
        expect(
          verifySignature(
            scheme,
            secret,
            {
              ...event,
              headers: [...event.headers, [header[0].toUpperCase(), header[1]]],
            },
            now,
          ),
        ).toBe(false);
      }
    }
  });
}

for (const scheme of ["stripe", "standard-webhooks"] as const) {
  test(`${scheme} checks timestamps and signature rotation`, () => {
    const body = Buffer.from('{"test": 2432232314}');
    for (const offset of [-301, 301])
      expect(
        verifySignature(
          scheme,
          secret,
          signed(scheme, body, String(Number(timestamp) + offset)),
          now,
        ),
      ).toBe(false);
    for (const offset of [-300, 300])
      expect(
        verifySignature(
          scheme,
          secret,
          signed(scheme, body, String(Number(timestamp) + offset)),
          now,
        ),
      ).toBe(true);
    for (const time of ["1e9", "1700000000.1", "-1", "NaN", "9007199254740992"])
      expect(
        verifySignature(scheme, secret, signed(scheme, body, time), now),
      ).toBe(false);
    const event = signed(scheme, body);
    const signature = event.headers.at(-1)!;
    const bad =
      scheme === "stripe"
        ? `,v1=${"00".repeat(32)}`
        : ` v1,${Buffer.alloc(32).toString("base64")}`;
    signature[1] += bad;
    expect(verifySignature(scheme, secret, event, now)).toBe(true);
    signature[1] += scheme === "stripe" ? ",v1=invalid" : " v1,invalid";
    expect(verifySignature(scheme, secret, event, now)).toBe(false);
  });
}

test("algorithm-specific malformed headers and keys fail closed", () => {
  const body = Buffer.from("body");
  const stripe = signed("stripe", body);
  stripe.headers[0]![1] += `,t=${timestamp}`;
  expect(verifySignature("stripe", secret, stripe, now)).toBe(false);
  const standard = signed("standard-webhooks", body);
  standard.headers[0]![1] = "id.with.dots";
  expect(verifySignature("standard-webhooks", secret, standard, now)).toBe(
    false,
  );
  for (const key of [
    "whsec_",
    "whsec_!!!",
    "whsk_aGVsbG8=",
    "whsec_YR==",
    "whsec_YQ",
  ])
    expect(signingKey("standard-webhooks", key)).toBeNull();
  expect(signingKey("standard-webhooks", "whsec_YQ==")).toEqual(
    Buffer.from("a"),
  );
  expect(signingKey("standard-webhooks", "YQ==")).toEqual(Buffer.from("a"));
  for (const value of [
    "sha1=ab",
    "sha256=gg",
    `sha256=${"a".repeat(63)}`,
    `sha256=${"a".repeat(64)},sha256=${"b".repeat(64)}`,
  ])
    expect(
      verifySignature(
        "github",
        secret,
        record(body, [["x-hub-signature-256", value]]),
        now,
      ),
    ).toBe(false);
  expect(
    verifySignature(
      "standard-webhooks",
      secret,
      record(body, [
        ["svix-id", id],
        ["svix-timestamp", timestamp],
        ["svix-signature", "v1,abc"],
      ]),
      now,
    ),
  ).toBe(false);
});

test("Stripe 23.3.0 official generateTestHeaderStringAsync fixture", () => {
  const body = Buffer.from(
    JSON.stringify({ id: "evt_test_webhook", object: "event" }, null, 2),
  );
  const event = record(body, [
    [
      "Stripe-Signature",
      "t=1700000000,v1=4f1cd7feda9826e746b7d482c4badebb657398df1099e1046364f6196a230150",
    ],
  ]);
  expect(verifySignature("stripe", "whsec_test_secret", event, now)).toBe(true);
});

test("Standard Webhooks 1.4.2 official sign fixture", () => {
  const event = record(Buffer.from('{"test": 2432232314}'), [
    ["webhook-id", id],
    ["webhook-timestamp", timestamp],
    ["webhook-signature", "v1,hw6D+jquXiPwVQiZTwb2ek9FSrOofldv7tv4JVMsFUY="],
  ]);
  expect(verifySignature("standard-webhooks", secret, event, now)).toBe(true);
});
