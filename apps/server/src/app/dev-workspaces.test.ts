import { expect, test } from "bun:test";
import { devWorkspaceEnv } from "./dev-workspaces";

test("development enables workspaces by default", () => {
  expect(devWorkspaceEnv({})["CRUMBLE_WORKSPACES"]).toBe("1");
});

test("development preserves a workspace override", () => {
  expect(devWorkspaceEnv({ CRUMBLE_WORKSPACES: "0" })).toEqual({
    CRUMBLE_WORKSPACES: "0",
  });
});
