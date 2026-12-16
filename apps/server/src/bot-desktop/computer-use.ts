import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import type {
  ImageContent,
  Static,
  TextContent,
  Usage,
} from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { z } from "zod";
import {
  DESKTOP_CHROME_APPS,
  DESKTOP_ENV_FILE,
} from "../../workspace-image/guest";
import { COMPUTER_USE_TOOL_NAME } from "../contract/tools";
import type { LoginFill } from "../logins/login-fill";
import { errorText } from "../shared/errors";
import type { ControlState } from "./desktop-control";
import {
  fillLogin,
  passwordMayShow,
  restoreFilled,
} from "./computer-use-login";
import type { DesktopFills } from "./computer-use-login";

export const DRIVER_ARGS = "CRUMBLE_DRIVER_ARGS";

const DESKTOP_SESSION = "crumble-desktop";
const ENDED_SESSION = /session has ended/i;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const DESKTOP_CHROME = new Set(DESKTOP_CHROME_APPS);

const STALE_CONTROL =
  "Control changed hands: the owner used the bot desktop and handed it back. The screen may have changed and element numbers are stale. Capture before acting.";

const PASSWORD_SCREENSHOT_REFUSED =
  "REFUSED: a password was typed into the Chromium running on the bot desktop, and a screenshot could show it. Screenshots return once Chromium restarts.";

const OBSERVE_TOOLS = new Set([
  "list_tools",
  "describe",
  "list_windows",
  "list_apps",
  "get_window_state",
  "get_desktop_state",
  "get_browser_state",
  "verify_state",
]);

const isObserveTool = (tool: string) =>
  OBSERVE_TOOLS.has(tool) ||
  tool.startsWith("list_") ||
  tool.startsWith("get_");

export type DesktopShell = Pick<
  ExecutionEnv,
  "exec" | "writeFile" | "readBinaryFile"
>;

export type ComputerUseResult = {
  content: Array<TextContent | ImageContent>;
  isError: boolean;
  usage?: Usage;
};

const OWNER_KEPT_CONTROL =
  "The owner still has control of the bot desktop, so nothing was done. Try again later or ask the owner to hand it back.";

/**
 * Waits until the bot holds the desktop; `undefined` means the owner kept it
 * past the gate's limit. `seen` is the control change count at the last
 * action, kept on the gate so a fresh toolset still notices a hand-back.
 */
export type ControlGate = {
  untilBot(context: Context): Promise<ControlState | undefined>;
  seen?: number | undefined;
};

export type ComputerUseOptions = {
  gate?: ControlGate | undefined;
  logins?: LoginFill | undefined;
  fills?: DesktopFills | undefined;
};

export type ComputerUseState = {
  shell: DesktopShell;
  gate: ControlGate | undefined;
  session: string;
  logins: LoginFill | undefined;
  filled: Map<string, string>;
  browsers: Set<string>;
  fills: DesktopFills | undefined;
};

export function computerUseState(
  shell: DesktopShell,
  { gate, logins, fills }: ComputerUseOptions = {},
): ComputerUseState {
  return {
    shell,
    gate,
    session: DESKTOP_SESSION,
    logins,
    filled: new Map(),
    browsers: new Set(),
    fills,
  };
}

const jsonObject = z.record(z.string(), z.json());

export type DriverArgs = z.infer<typeof jsonObject>;

export const loose = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);

const windowSchema = z.object({
  pid: z.number(),
  window_id: z.number(),
  app_name: z.string(),
  title: z.string(),
});

export type Window = z.infer<typeof windowSchema>;

export const isChromium = (window: Window) =>
  window.app_name.startsWith("Chromium");

const driverError = z.union([
  z.string().transform((message) => ({ code: undefined, message })),
  z.object({ code: loose(z.string()), message: loose(z.string()) }),
]);

const driverReply = z.looseObject({
  status: loose(z.string()),
  effect: loose(z.string()),
  code: loose(z.string()),
  summary: loose(z.string()),
  message: loose(z.string()),
  detail: loose(z.string()),
  error: loose(driverError),
  refusal: loose(
    z.object({ code: loose(z.string()), message: loose(z.string()) }),
  ),
  windows: loose(z.array(windowSchema)),
});

export type DriverReply = z.infer<typeof driverReply>;

export const codeOf = (reply: DriverReply) =>
  reply.code ?? reply.refusal?.code ?? reply.error?.code;

export const refusalOf = (reply: DriverReply) => {
  const code = codeOf(reply);
  const refused =
    reply.status === "refused" ||
    reply.effect === "refused" ||
    reply.effect === "none" ||
    reply.error !== undefined ||
    Boolean(code?.endsWith("_unavailable"));

  return refused ? (code ?? "refused") : undefined;
};

export const messageOf = (reply: DriverReply) =>
  [
    reply.summary,
    reply.refusal?.message,
    reply.message,
    reply.detail,
    reply.error?.message,
  ].find(Boolean);

export const textResult = (
  value: string,
  isError = false,
): ComputerUseResult => ({
  content: [{ type: "text", text: value }],
  isError,
});

export function scrubText(state: ComputerUseState, text: string) {
  const labels = new Map<string, string>();

  for (const [value, label] of state.filled) {
    for (const form of [value, JSON.stringify(value).slice(1, -1)]) {
      if (form) {
        labels.set(form, label);
      }
    }
  }

  if (!labels.size) {
    return text;
  }

  const pattern = new RegExp(
    [...labels.keys()]
      .sort((a, b) => b.length - a.length)
      .map((form) => form.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
      .join("|"),
    "g",
  );

  return text.replaceAll(pattern, (form) => labels.get(form) ?? form);
}

function scrubResult(
  state: ComputerUseState,
  result: ComputerUseResult,
): ComputerUseResult {
  if (!state.filled.size) {
    return result;
  }

  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text"
        ? { ...part, text: scrubText(state, part.text) }
        : part,
    ),
  };
}

export async function sh(
  shell: Pick<DesktopShell, "exec">,
  command: string,
  context: Context,
  env?: Record<string, string>,
) {
  let output = "";

  const result = await shell.exec(
    `. ${DESKTOP_ENV_FILE}; ${command}`,
    { onOutput: (text) => (output += text), ...(env && { env }) },
    context,
  );

  if (!result.ok) {
    throw result.error;
  }

  return output;
}

function parseReply(state: ComputerUseState, output: string): DriverReply {
  try {
    const parsed = driverReply.safeParse(JSON.parse(output));

    if (parsed.success) {
      return parsed.data;
    }
  } catch {}

  return {
    error: {
      code: undefined,
      message:
        scrubText(state, output.trim()).slice(0, 500) ||
        "cua-driver returned nothing",
    },
  };
}

async function callDriver(
  state: ComputerUseState,
  tool: string,
  args: DriverArgs,
  context: Context,
  screenshot: boolean,
) {
  const id = randomUUID();
  const png = `/tmp/computer-use-${id}.png`;
  const jpg = `/tmp/computer-use-${id}.jpg`;
  const shot = screenshot ? ` --screenshot-out-file ${png}` : "";

  const raw = await sh(
    state.shell,
    `printf '%s' "$${DRIVER_ARGS}" | cua-driver call ${tool}${shot}`,
    context,
    { [DRIVER_ARGS]: JSON.stringify({ session: state.session, ...args }) },
  );

  const reply = parseReply(state, raw);

  if (!screenshot) {
    return { raw, reply };
  }

  try {
    const converted = await state.shell.exec(
      `convert ${png} -quality 75 ${jpg}`,
      undefined,
      context,
    );

    if (!converted.ok || converted.value.exitCode !== 0) {
      return { raw, reply };
    }

    const image = await state.shell.readBinaryFile(jpg, context);

    return {
      raw,
      reply,
      image: image.ok ? Buffer.from(image.value).toString("base64") : undefined,
    };
  } finally {
    await state.shell.exec(`rm -f ${png} ${jpg}`, undefined, context);
  }
}

export async function driverCall(
  state: ComputerUseState,
  tool: string,
  args: DriverArgs,
  context: Context,
  screenshot = false,
) {
  const first = await callDriver(state, tool, args, context, screenshot);

  if (!ENDED_SESSION.test(messageOf(first.reply) ?? "")) {
    return first;
  }

  await callDriver(state, "start_session", {}, context, false);

  return callDriver(state, tool, args, context, screenshot);
}

export async function listWindows(state: ComputerUseState, context: Context) {
  const { reply } = await driverCall(state, "list_windows", {}, context);

  if (!reply.windows && refusalOf(reply)) {
    throw new Error(messageOf(reply) ?? codeOf(reply) ?? "list_windows failed");
  }

  return (reply.windows ?? []).filter(
    (each) => !DESKTOP_CHROME.has(each.app_name.toLowerCase()),
  );
}

async function controlTurn(
  state: ComputerUseState,
  tool: string,
  context: Context,
): Promise<string | undefined> {
  const { gate } = state;

  if (!gate) {
    return undefined;
  }

  const lease = await gate.untilBot(context);

  if (!lease) {
    return OWNER_KEPT_CONTROL;
  }
  const changed = gate.seen !== undefined && lease.changes !== gate.seen;

  gate.seen = lease.changes;

  return changed && !isObserveTool(tool) ? STALE_CONTROL : undefined;
}

async function screenshotBlocked(state: ComputerUseState, context: Context) {
  try {
    return await passwordMayShow(state, context);
  } catch {
    return true;
  }
}

export const computerUseParameters = Type.Object({
  tool: Type.String({
    description:
      "Native cua-driver tool name (e.g. list_windows, get_window_state, get_desktop_state, click, double_click, right_click, drag, scroll, type_text, press_key, hotkey, set_value, launch_app, list_apps, bring_to_front, browser_navigate, browser_click, browser_type, browser_pointer, get_browser_state, verify_state), or 'list_tools' or 'describe'.",
  }),
  args: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        "JSON arguments object passed to the tool. For 'describe', pass { tool: '<name>' }.",
    }),
  ),
  screenshot: Type.Optional(
    Type.Boolean({
      description:
        "Attach a JPEG screenshot from cua-driver via --screenshot-out-file. Blocked while a filled password may show.",
    }),
  ),
});

export type ComputerUseArgs = Static<typeof computerUseParameters>;

const IMAGE_DATA_KEY = /_b64$/;

function withoutImageData(raw: string) {
  try {
    const parsed = jsonObject.safeParse(JSON.parse(raw));

    if (!parsed.success) {
      return raw;
    }
    const entries = Object.entries(parsed.data);
    const kept = entries.filter(([key]) => !IMAGE_DATA_KEY.test(key));

    return kept.length === entries.length
      ? raw
      : JSON.stringify(Object.fromEntries(kept), null, 2);
  } catch {
    return raw;
  }
}

async function dispatch(
  state: ComputerUseState,
  input: ComputerUseArgs,
  context: Context,
): Promise<ComputerUseResult> {
  const { tool, screenshot = false } = input;
  const parsedArgs = jsonObject.safeParse(input.args ?? {});

  if (!parsedArgs.success) {
    return textResult("args must be a JSON object", true);
  }

  const args = parsedArgs.data;

  if (tool === "list_tools") {
    const output = await sh(state.shell, "cua-driver list-tools", context);

    return textResult(output.trim());
  }

  if (tool === "describe") {
    const toolArg = args["tool"];
    const nameArg = args["name"];
    const target =
      typeof toolArg === "string"
        ? toolArg
        : typeof nameArg === "string"
          ? nameArg
          : "";

    if (!TOOL_NAME.test(target)) {
      return textResult(
        "describe requires args.tool (a valid cua-driver tool name)",
        true,
      );
    }

    const output = await sh(
      state.shell,
      `cua-driver describe ${target}`,
      context,
    );

    return textResult(output.trim());
  }

  if (tool === "fill_login") {
    return fillLogin(state, args, context);
  }

  if (!TOOL_NAME.test(tool)) {
    return textResult(`invalid tool name: ${tool}`, true);
  }

  const wantsScreenshot =
    screenshot ||
    tool === "get_desktop_state" ||
    Boolean(args["include_screenshot"]);

  if (wantsScreenshot && (await screenshotBlocked(state, context))) {
    return textResult(PASSWORD_SCREENSHOT_REFUSED, true);
  }

  const { raw, reply, image } = await driverCall(
    state,
    tool,
    args,
    context,
    screenshot,
  );

  const text =
    withoutImageData(raw).trim() ||
    messageOf(reply) ||
    "cua-driver returned nothing";
  const content: Array<TextContent | ImageContent> = [{ type: "text", text }];

  if (image) {
    content.push({ type: "image", data: image, mimeType: "image/jpeg" });
  }

  return { content, isError: Boolean(refusalOf(reply)) };
}

export function createComputerUse(
  shell: DesktopShell,
  options: ComputerUseOptions = {},
) {
  const state = computerUseState(shell, options);

  return {
    run: async (
      input: ComputerUseArgs,
      context: Context,
    ): Promise<ComputerUseResult> => {
      const stale = await controlTurn(state, input.tool, context);

      if (stale) {
        return textResult(stale, true);
      }

      try {
        await restoreFilled(state);

        return scrubResult(state, await dispatch(state, input, context));
      } catch (error) {
        return textResult(`error: ${errorText(error)}`, true);
      }
    },
  };
}

const COMPUTER_USE_DESCRIPTION =
  "Operate the bot desktop directly via cua-driver (XFCE with Chromium, Thunar, terminal, and X11 apps). " +
  "Pass any native cua-driver tool name in `tool` with its JSON `args`, or use `tool='list_tools'` and `tool='describe'` (with `args={ tool: '<name>' }`) to inspect schemas. " +
  "Common tools: list_windows, get_window_state, get_desktop_state, click, double_click, right_click, drag, scroll, type_text, press_key, hotkey, set_value, launch_app, list_apps, bring_to_front, browser_navigate, browser_click, browser_type, browser_pointer, get_browser_state, verify_state. " +
  "Set `screenshot: true` to attach a JPEG screenshot. " +
  "Nothing checks your actions before they happen: before anything that buys, pays, sends, submits, or deletes and that the owner did not ask for in so many words, stop and get the owner's go-ahead.";

const FILL_LOGIN_DESCRIPTION =
  " Use `tool='fill_login'` with `args={ login, field, ref, target_id?, tab_id? }` to fill saved credentials into an https Chromium page without seeing the secret.";

export type DesktopTurn = { refused: string } | { release: () => void };

export type DesktopAccess = {
  keepAwake: () => () => void;
  start: (context: Context) => Promise<void>;
};

export async function beginDesktopTurn(
  access: DesktopAccess,
  context: Context,
): Promise<DesktopTurn> {
  const release = access.keepAwake();

  try {
    await access.start(context);
  } catch (error) {
    release();
    throw error;
  }

  return { release };
}

/**
 * Waits for its turn at the desktop and returns the release. A rejection
 * means the wait was aborted.
 */
export type DesktopLock = (context: Context) => Promise<() => void>;

/**
 * One desktop per bot, so one computer_use call at a time per bot across all
 * of its conversations: a call's driver steps (a fill, a session restart, a
 * screenshot) never interleave with another's. Keyed by bot; an entry lives
 * only while a call holds or waits for it.
 */
export function desktopLocks() {
  const tails = new Map<string, Promise<void>>();

  return (key: string): DesktopLock =>
    async (context) => {
      const previous = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => held);

      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      });

      const signal = context.abortSignal;
      let onAbort: (() => void) | undefined;

      try {
        await Promise.race([
          previous,
          new Promise<never>((_, reject) => {
            onAbort = () =>
              reject(signal?.reason ?? new Error("computer_use was aborted"));

            if (signal?.aborted) {
              onAbort();
            } else {
              signal?.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } catch (error) {
        release();
        throw error;
      } finally {
        if (onAbort) {
          signal?.removeEventListener("abort", onAbort);
        }
      }

      return release;
    };
}

export function computerUseTool({
  gateFor,
  logins,
  fills,
  begin,
  lock,
}: {
  gateFor?: ((conversationId: string) => ControlGate) | undefined;
  logins?: LoginFill | undefined;
  fills?: DesktopFills | undefined;
  begin?: ((context: Context) => Promise<DesktopTurn>) | undefined;
  lock?: DesktopLock | undefined;
} = {}) {
  const instances = new Map<string, ReturnType<typeof createComputerUse>>();

  return defineTool({
    name: COMPUTER_USE_TOOL_NAME,
    description: logins
      ? COMPUTER_USE_DESCRIPTION + FILL_LOGIN_DESCRIPTION
      : COMPUTER_USE_DESCRIPTION,
    parameters: computerUseParameters,
    callers: ["model"],
    replay: "unsafe",
    execute: async (args, api, callContext) => {
      const env = api.env;

      if (!env) {
        return {
          output: [
            {
              type: "text" as const,
              text: "No bot desktop is available here.",
            },
          ],
          isError: true,
        };
      }

      const key = String(api.conversationId);
      let computer = instances.get(key);

      if (!computer) {
        computer = createComputerUse(env, {
          gate: gateFor?.(key),
          logins,
          fills,
        });
        instances.set(key, computer);
      }

      const unlock = await lock?.(callContext);
      let result: ComputerUseResult;

      try {
        const turn = begin
          ? await begin(callContext).catch((error: unknown): DesktopTurn => {
              if (callContext.abortSignal?.aborted) {
                throw error;
              }

              return {
                refused: `The bot desktop could not start: ${errorText(error)}`,
              };
            })
          : undefined;

        if (turn && "refused" in turn) {
          return {
            output: [{ type: "text" as const, text: turn.refused }],
            isError: true,
          };
        }

        try {
          result = await computer.run(args, callContext);
        } finally {
          turn?.release();
        }
      } finally {
        unlock?.();
      }

      return {
        output: result.content,
        isError: result.isError,
        ...(result.usage && { usage: result.usage }),
      };
    },
  });
}
