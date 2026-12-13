import { expect, test } from "bun:test";
import { assertWorkspaceBackend } from "./workspace-backend";

test("a removed workspace backend stops startup and names the value", () => {
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACE_BACKEND: "railway" }),
  ).toThrow(
    "CRUMBLE_WORKSPACE_BACKEND=railway is not supported: Railway workspaces were removed and Microsandbox is the only workspace backend.",
  );
});

test("Microsandbox and an unset backend start", () => {
  expect(() => assertWorkspaceBackend({})).not.toThrow();
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACE_BACKEND: "" }),
  ).not.toThrow();
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACE_BACKEND: "microsandbox" }),
  ).not.toThrow();
});

test("a server still configured with workspace images stops startup and says how to move on", () => {
  expect(() =>
    assertWorkspaceBackend({
      CRUMBLE_WORKSPACE_IMAGE:
        "ghcr.io/crumble-project/crumble-workspace:0.8.0",
    }),
  ).toThrow(
    "CRUMBLE_WORKSPACE_IMAGE is no longer read: workspaces boot NixOS from the template in apps/server/workspace-image, with the bot desktop. Unset CRUMBLE_WORKSPACE_IMAGE and set CRUMBLE_WORKSPACES=1 to keep workspaces.",
  );
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACE_DESKTOP_IMAGE: "desktop" }),
  ).toThrow("CRUMBLE_WORKSPACE_DESKTOP_IMAGE is no longer read");
});

test("empty workspace image variables are ignored", () => {
  expect(() =>
    assertWorkspaceBackend({
      CRUMBLE_WORKSPACE_IMAGE: "",
      CRUMBLE_WORKSPACE_DESKTOP_IMAGE: "",
    }),
  ).not.toThrow();
});

test("CRUMBLE_WORKSPACES takes only 1 or 0", () => {
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACES: "1" }),
  ).not.toThrow();
  expect(() =>
    assertWorkspaceBackend({ CRUMBLE_WORKSPACES: "0" }),
  ).not.toThrow();
  expect(() => assertWorkspaceBackend({ CRUMBLE_WORKSPACES: "yes" })).toThrow(
    "CRUMBLE_WORKSPACES=yes is not supported",
  );
});
