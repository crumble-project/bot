import { createHmac, timingSafeEqual } from "node:crypto";
import type { SignatureScheme } from "../contract/event-sources";
import { secretKey } from "../secrets/secret-key";
import type { RelayEvent } from "./event-repository";

export const signingSecretKey = (id: string) =>
  secretKey("event-source", id, "signing-secret");

const base64 = (value: string) => {
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
};

export function signingKey(scheme: SignatureScheme, secret: string) {
  if (!secret) {
    return null;
  }
  if (scheme !== "standard-webhooks") {
    return Buffer.from(secret, "utf8");
  }
  const key = base64(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  return key?.length ? key : null;
}

const header = (event: RelayEvent, name: string) => {
  const values = event.headers.filter(([key]) => key.toLowerCase() === name);
  return values.length === 1 ? values[0]?.[1] : undefined;
};

const fresh = (timestamp: string, now: number) =>
  /^[0-9]+$/.test(timestamp) &&
  Number.isSafeInteger(Number(timestamp)) &&
  Math.abs(Math.floor(now / 1000) - Number(timestamp)) <= 300;

const matches = (digest: Buffer, candidate: Buffer | null) =>
  candidate !== null &&
  candidate.length === digest.length &&
  timingSafeEqual(digest, candidate);

const hex = (value: string) =>
  /^[a-fA-F0-9]{64}$/.test(value) ? Buffer.from(value, "hex") : null;

export function verifySignature(
  scheme: SignatureScheme,
  secret: string,
  event: RelayEvent,
  now: number,
): boolean {
  const key = signingKey(scheme, secret);
  const body = base64(event.body);
  if (!key || !body) {
    return false;
  }

  const mac = createHmac("sha256", key);
  if (scheme === "github") {
    const signature = header(event, "x-hub-signature-256");
    return (
      !!signature?.startsWith("sha256=") &&
      matches(mac.update(body).digest(), hex(signature.slice(7)))
    );
  }

  if (scheme === "stripe") {
    const signature = header(event, "stripe-signature");
    if (!signature) {
      return false;
    }
    const parts = signature.split(",").map((part) => part.trim().split("="));
    if (parts.some((part) => part.length !== 2 || !part[0] || !part[1])) {
      return false;
    }
    const timestamps = parts.filter(([version]) => version === "t");
    const timestamp = timestamps[0]?.[1];
    if (timestamps.length !== 1 || !timestamp || !fresh(timestamp, now)) {
      return false;
    }
    const candidates = parts
      .filter(([version]) => version === "v1")
      .map(([, value]) => hex(value ?? ""));
    if (
      !candidates.length ||
      candidates.some((candidate) => candidate === null)
    ) {
      return false;
    }
    const digest = mac.update(`${timestamp}.`).update(body).digest();
    return candidates.some((candidate) => matches(digest, candidate));
  }

  if (scheme !== "standard-webhooks") {
    return false;
  }
  const id = header(event, "webhook-id");
  const timestamp = header(event, "webhook-timestamp");
  const signature = header(event, "webhook-signature");
  if (
    !id ||
    !/^[^\s.]+$/.test(id) ||
    !timestamp ||
    !fresh(timestamp, now) ||
    !signature
  ) {
    return false;
  }
  const parts = signature.split(" ").map((part) => part.split(","));
  if (parts.some((part) => part.length !== 2 || !part[0] || !part[1])) {
    return false;
  }
  const candidates = parts
    .filter(([version]) => version === "v1")
    .map(([, value]) => base64(value ?? ""));
  if (
    !candidates.length ||
    candidates.some((candidate) => candidate?.length !== 32)
  ) {
    return false;
  }
  const digest = mac.update(`${id}.${timestamp}.`).update(body).digest();
  return candidates.some((candidate) => matches(digest, candidate));
}
