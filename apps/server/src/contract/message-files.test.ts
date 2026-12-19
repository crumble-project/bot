import { expect, test } from "bun:test";
import { attachmentIndex, messageInput } from "./api-contract";

test("bot messages accept file IDs and reject base64 attachments", () => {
  const requestId = crypto.randomUUID();
  const fileId = crypto.randomUUID();
  expect(
    messageInput.safeParse({ requestId, content: "", files: [fileId] }).success,
  ).toBe(true);
  expect(
    messageInput.safeParse({ requestId, content: "", files: ["invalid"] })
      .success,
  ).toBe(false);
  expect(
    messageInput.safeParse({
      requestId,
      content: "",
      attachments: [{ name: "a.txt", mimeType: "text/plain", data: "YQ==" }],
    }).success,
  ).toBe(false);
});

test("messages accept more than eight files and expose later attachment indexes", () => {
  const files = Array.from({ length: 25 }, () => crypto.randomUUID());
  expect(
    messageInput.parse({ requestId: crypto.randomUUID(), content: "", files })
      .files,
  ).toEqual(files);
  expect(attachmentIndex.parse("24")).toBe(24);
  expect(attachmentIndex.safeParse("-1").success).toBe(false);
});
