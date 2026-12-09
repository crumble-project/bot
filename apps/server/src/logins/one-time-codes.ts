import { Secret, TOTP, URI } from "otpauth";

const ALGORITHMS = new Set(["SHA1", "SHA256", "SHA512"]);

export type OneTimeSecret = {
  totp: TOTP;
  digits: number;
  periodSeconds: number;
  algorithm: string;
};

export function parseOneTimeSecret(text: string): OneTimeSecret | undefined {
  const trimmed = text.trim();

  if (!trimmed) {
    return undefined;
  }

  try {
    if (trimmed.startsWith("otpauth:")) {
      const url = new URL(trimmed);
      if (url.protocol !== "otpauth:" || url.hostname !== "totp") {
        return undefined;
      }
      const periodParam = url.searchParams.get("period");
      if (periodParam !== null) {
        const period = Number(periodParam);
        if (!Number.isSafeInteger(period) || period <= 0) {
          return undefined;
        }
      }
      const parsed = URI.parse(trimmed);
      if (!("period" in parsed)) {
        return undefined;
      }
      const algorithm = parsed.algorithm.toUpperCase();
      if (
        !parsed.secret.bytes.length ||
        !ALGORITHMS.has(algorithm) ||
        ![6, 7, 8].includes(parsed.digits)
      ) {
        return undefined;
      }
      return {
        totp: parsed,
        digits: parsed.digits,
        periodSeconds: parsed.period,
        algorithm: algorithm.toLowerCase(),
      };
    }

    const cleaned = trimmed.replaceAll(/\s/g, "").toUpperCase();
    if (!/^[A-Z2-7]+=*$/.test(cleaned)) {
      return undefined;
    }
    const secret = Secret.fromBase32(cleaned);
    if (!secret.bytes.length) {
      return undefined;
    }
    const totp = new TOTP({ secret, digits: 6, period: 30, algorithm: "SHA1" });
    return { totp, digits: 6, periodSeconds: 30, algorithm: "sha1" };
  } catch {
    return undefined;
  }
}

export function oneTimeCode(secret: OneTimeSecret, atMs: number) {
  return secret.totp.generate({ timestamp: atMs });
}
