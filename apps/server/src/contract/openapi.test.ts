import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";
import { openAPIDocument } from "./api-contract";
import { chatSnapshotResponse } from "./api-responses";

describe("exported response and parameter schemas", () => {
  test("HTTP and event transcripts reference the same named block contract", () => {
    const document = openAPIDocument();
    const snapshot = z.toJSONSchema(chatSnapshotResponse);

    expect(document.components?.schemas?.["TranscriptMessage"]).toMatchObject({
      properties: {
        blocks: { items: { $ref: "#/components/schemas/TranscriptBlock" } },
      },
    });
    expect(snapshot).toMatchObject({
      properties: {
        messages: {
          items: {
            properties: {
              blocks: { items: { $ref: "#/$defs/TranscriptBlock" } },
            },
          },
        },
      },
    });

    const ajv = new Ajv2020({ strict: false, validateFormats: false });

    ajv.addSchema(document, "contract");
    ajv.addSchema(snapshot, "snapshot");

    const http = ajv.compile({
      $ref: "contract#/components/schemas/TranscriptBlock",
    });

    const event = ajv.compile({ $ref: "snapshot#/$defs/TranscriptBlock" });

    for (const [block, accepted] of [
      [{ type: "text", text: "hello" }, true],
      [{ type: "thinking", thinking: "hmm", redacted: true }, true],
      [{ type: "image", mimeType: "image/png" }, true],
      [
        {
          type: "toolCall",
          id: "call",
          name: "bash",
          arguments: { command: "pwd" },
        },
        true,
      ],
      [{ type: "text" }, false],
      [{ type: "toolCall", id: "call", name: 42, arguments: {} }, false],
    ] as const) {
      expect(http(block)).toBe(accepted);
      expect(event(block)).toBe(accepted);
    }
  });

  test("nullable resource responses accept null", () => {
    const document = openAPIDocument();
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    ajv.addSchema(document, "contract");

    for (const [path, method, status] of [
      ["/v1/agents/{id}", "patch", "200"],
      ["/v1/agents/{id}/duplicate", "post", "201"],
      ["/v1/schedules/{id}", "patch", "200"],
      ["/v1/mcp-servers/{id}", "patch", "200"],
    ]) {
      const escaped = path!.replaceAll("~", "~0").replaceAll("/", "~1");

      const validator = ajv.compile({
        $ref: `contract#/paths/${escaped}/${method}/responses/${status}/content/application~1json/schema`,
      });

      expect(validator(null)).toBe(true);
      expect(validator("invalid resource")).toBe(false);
    }
  });

  test("schedule admission results describe execution fields without requiring them", () => {
    const document = openAPIDocument();
    const result = document.components?.schemas?.["ScheduleRunResult"];

    expect(result).toMatchObject({
      properties: {
        agentId: { type: "string" },
        conversationId: { type: "string" },
        prompt: { type: "string" },
        createdAt: { type: "string" },
        updatedAt: { type: "string" },
      },
    });
    const ajv = new Ajv2020({ strict: false, validateFormats: false });

    ajv.addSchema(document, "contract");

    const validate = ajv.compile({
      $ref: "contract#/components/schemas/ScheduleRun",
    });

    expect(validate({ admitted: false })).toBe(true);
    expect(
      validate({ admitted: true, result: { id: "e1", status: "pending" } }),
    ).toBe(true);
    expect(validate({ admitted: true, result: { agentId: 123 } })).toBe(false);
  });

  test("settings and operations that Axon chat ignores are marked deprecated", () => {
    const document = openAPIDocument();
    const schemas = document.components?.schemas ?? {};
    const operation = (path: string, method: "get" | "post" | "patch") =>
      document.paths?.[path]?.[method];
    const requestInference = (path: string, method: "post" | "patch") => {
      const body = operation(path, method)?.requestBody;
      const schema =
        body && "content" in body
          ? body.content["application/json"]?.schema
          : undefined;

      return schema && "properties" in schema
        ? schema.properties?.["inference"]
        : undefined;
    };
    const deprecatedInference = {
      properties: {
        thinkingLevel: expect.not.objectContaining({ deprecated: true }),
        temperature: { deprecated: true },
        maxOutputTokens: { deprecated: true },
      },
    };

    expect(operation("/v1/agents/{id}/compact", "post")).toMatchObject({
      deprecated: true,
      responses: { "503": {} },
    });
    expect(operation("/v1/agents/{id}/chat", "get")).not.toHaveProperty(
      "deprecated",
    );
    expect(requestInference("/v1/agents", "post")).toMatchObject(
      deprecatedInference,
    );
    expect(requestInference("/v1/agents/{id}", "patch")).toMatchObject(
      deprecatedInference,
    );
    expect(schemas["Agent"]).toMatchObject({
      properties: { inference: deprecatedInference },
    });
    expect(schemas["ChatSnapshot"]).toMatchObject({
      allOf: expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({
            live: expect.objectContaining({ deprecated: true }),
            usage: expect.objectContaining({ deprecated: true }),
            partial: expect.not.objectContaining({ deprecated: true }),
          }),
        }),
      ]),
    });
    expect(JSON.stringify(document)).not.toContain("Pi Durable");
  });

  test("all path parameters are required", () => {
    const document = openAPIDocument();
    const parameters: [string, string, string, boolean | undefined][] = [];

    for (const [route, path] of Object.entries(document.paths ?? {})) {
      for (const method of ["get", "put", "post", "patch", "delete"] as const) {
        for (const parameter of path?.[method]?.parameters ?? []) {
          if ("in" in parameter && parameter.in === "path")
            parameters.push([
              route,
              method,
              parameter.name,
              parameter.required,
            ]);
        }
      }
    }

    expect(parameters).toContainEqual(["/v1/agents/{id}", "get", "id", true]);
    expect(parameters.filter(([, , , required]) => required !== true)).toEqual(
      [],
    );
  });
});
