import { expect, test } from "bun:test";
import { authentikConfig } from "./authentik";

const env = {
  CRUMBLE_AUTHENTIK_ISSUER: "https://identity.example/application/o/crumble/",
  CRUMBLE_AUTHENTIK_CLIENT_ID: "client",
  CRUMBLE_AUTHENTIK_CLIENT_SECRET: "secret",
};

test("requires complete Authentik configuration and defaults admin group", () => {
  expect(() => authentikConfig({})).toThrow();
  expect(() =>
    authentikConfig({ ...env, CRUMBLE_AUTHENTIK_CLIENT_SECRET: "" }),
  ).toThrow();
  expect(authentikConfig(env)).toEqual({
    issuer: env.CRUMBLE_AUTHENTIK_ISSUER,
    clientId: "client",
    clientSecret: "secret",
    adminGroup: "crumble-admins",
    migration: false,
  });
  expect(
    authentikConfig({
      ...env,
      CRUMBLE_AUTH_MIGRATION: "1",
      CRUMBLE_AUTHENTIK_ADMIN_GROUP: "operators",
    }),
  ).toMatchObject({ migration: true, adminGroup: "operators" });
  expect(() =>
    authentikConfig({ ...env, CRUMBLE_AUTH_MIGRATION: "true" }),
  ).toThrow();
});

test("rejects unsafe issuer URLs but permits loopback HTTP", () => {
  for (const issuer of [
    "http://identity.example/",
    "file:///tmp/identity",
    "https://user:password@identity.example/",
    "https://identity.example/?query=x",
    "not a URL",
  ]) {
    expect(() =>
      authentikConfig({ ...env, CRUMBLE_AUTHENTIK_ISSUER: issuer }),
    ).toThrow();
  }
  for (const issuer of [
    "http://localhost:9000/",
    "http://127.0.0.1:9000/",
    "http://[::1]:9000/",
  ]) {
    expect(
      authentikConfig({ ...env, CRUMBLE_AUTHENTIK_ISSUER: issuer }).issuer,
    ).toBe(issuer);
  }
});
