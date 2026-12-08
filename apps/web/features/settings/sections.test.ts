import { expect, test } from "bun:test";
import { settingsSections } from "./sections";

test("Users is absent for everyone while operational workspace settings remain", () => {
  for (const admin of [false, true]) {
    const sections = settingsSections(admin);

    expect(sections.some((section) => section.label === "Users")).toBe(false);
    expect(sections.some((section) => section.to === "/settings/coding")).toBe(
      true,
    );
  }
});
