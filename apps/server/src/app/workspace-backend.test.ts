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
