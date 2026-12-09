import "reflect-metadata";
import { randomBytes } from "node:crypto";
import tls from "node:tls";
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  cryptoProvider,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { Context, Effect, Layer } from "effect";
import { accessOf } from "../shared/runner";
import type { Access, Runner } from "../shared/runner";
import { AgentCredentialRepository } from "./agent-credential-repository";

const KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN_ALGORITHM = { name: "ECDSA", hash: "SHA-256" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const AUTHORITY_DAYS = 3650;
const HOST_DAYS = 7;
const RENEW_MS = DAY_MS;
const AUTHORITY_NAME = "CN=Crumble credential proxy";

cryptoProvider.set(crypto);

const pkcs8Pem = async (key: CryptoKey) =>
  PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", key),
    "PRIVATE KEY",
  );

export function serialNumber(bytes: Uint8Array): string {
  const serial = Uint8Array.from(bytes);

  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;

  return Buffer.from(serial).toString("hex");
}

type Authority = {
  certificate: X509Certificate;
  certificatePem: string;
  key: CryptoKey;
};

type HostContext = { context: tls.SecureContext; expires: number };

export class CredentialAuthorities extends Context.Service<
  CredentialAuthorities,
  {
    readonly certificate: (agentId: string) => Effect.Effect<string>;
    readonly context: (
      agentId: string,
      host: string,
    ) => Effect.Effect<tls.SecureContext>;
  }
>()("crumble/credentials/CredentialAuthorities") {
  static readonly layer = Layer.effect(
    CredentialAuthorities,
    Effect.gen(function* () {
      const repository = yield* AgentCredentialRepository;

      const run = Effect.runPromiseWith(
        yield* Effect.context<AgentCredentialRepository>(),
      );

      const authorities = new Map<string, Promise<Authority>>();
      const hosts = new Map<string, Promise<HostContext>>();

      const hostKeys = crypto.subtle.generateKey(KEY_ALGORITHM, true, [
        "sign",
        "verify",
      ]);

      const loadAuthority = async (agentId: string): Promise<Authority> => {
        const saved =
          (await run(repository.getAuthority(agentId))) ??
          (await run(repository.saveAuthority(agentId, await newAuthority())));

        const certificate = new X509Certificate(saved.certificate);
        const keyDer = PemConverter.decodeFirst(saved.key);

        return {
          certificate,
          certificatePem: saved.certificate,
          key: await crypto.subtle.importKey(
            "pkcs8",
            keyDer,
            KEY_ALGORITHM,
            false,
            ["sign"],
          ),
        };
      };

      const authority = (agentId: string) => {
        let loading = authorities.get(agentId);

        if (!loading) {
          loading = loadAuthority(agentId);
          authorities.set(agentId, loading);
          loading.catch(() => authorities.delete(agentId));
        }

        return loading;
      };

      const hostContext = async (
        agentId: string,
        host: string,
      ): Promise<HostContext> => {
        const issuer = await authority(agentId);
        const keys = await hostKeys;
        const now = Date.now();
        const notAfter = new Date(now + HOST_DAYS * DAY_MS);

        const certificate = await X509CertificateGenerator.create({
          serialNumber: serialNumber(randomBytes(16)),
          subject: `CN=${host}`,
          issuer: AUTHORITY_NAME,
          notBefore: new Date(now - DAY_MS),
          notAfter,
          signingAlgorithm: SIGN_ALGORITHM,
          publicKey: keys.publicKey,
          signingKey: issuer.key,
          extensions: [
            new BasicConstraintsExtension(false, undefined, true),
            new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
            new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth], false),
            new SubjectAlternativeNameExtension(
              [{ type: "dns", value: host }],
              false,
            ),
            await AuthorityKeyIdentifierExtension.create(
              issuer.certificate,
              false,
            ),
          ],
        });

        return {
          context: tls.createSecureContext({
            cert: `${certificate.toString("pem")}\n`,
            key: `${await pkcs8Pem(keys.privateKey)}\n`,
          }),
          expires: notAfter.getTime(),
        };
      };

      const context = async (agentId: string, host: string) => {
        const key = `${agentId}\n${host}`;
        const cached = await hosts.get(key)?.catch(() => {});

        if (cached && cached.expires - Date.now() > RENEW_MS) {
          return cached.context;
        }

        const created = hostContext(agentId, host);

        hosts.set(key, created);
        created.catch(() => hosts.delete(key));

        return (await created).context;
      };

      return CredentialAuthorities.of({
        certificate: Effect.fn("CredentialAuthorities.certificate")(
          (agentId: string) =>
            Effect.promise(
              async () => (await authority(agentId)).certificatePem,
            ),
        ),
        context: Effect.fn("CredentialAuthorities.context")(
          (agentId: string, host: string) =>
            Effect.promise(() => context(agentId, host)),
        ),
      });
    }),
  );
}

async function newAuthority() {
  const keys = await crypto.subtle.generateKey(KEY_ALGORITHM, true, [
    "sign",
    "verify",
  ]);
  const now = Date.now();

  const certificate = await X509CertificateGenerator.createSelfSigned({
    serialNumber: serialNumber(randomBytes(16)),
    name: AUTHORITY_NAME,
    notBefore: new Date(now - DAY_MS),
    notAfter: new Date(now + AUTHORITY_DAYS * DAY_MS),
    signingAlgorithm: SIGN_ALGORITHM,
    keys,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(
        KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign,
        true,
      ),
      await SubjectKeyIdentifierExtension.create(keys.publicKey, false),
    ],
  });

  return {
    certificate: `${certificate.toString("pem")}\n`,
    key: `${await pkcs8Pem(keys.privateKey)}\n`,
  };
}

export type CredentialAuthoritiesAccess = Access<
  CredentialAuthorities["Service"]
>;

export const credentialAuthoritiesAccess = (
  runtime: Runner<CredentialAuthorities>,
): CredentialAuthoritiesAccess =>
  accessOf(
    runtime.runSync(Effect.flatMap(CredentialAuthorities, Effect.succeed)),
    runtime,
  );
