import type { Context } from "@earendil-works/chord";
import { z } from "zod";
import { loginFieldInput } from "../contract/secrets";
import type { LoginField } from "../contract/secrets";
import type { LoginFill, LoginSummary } from "../logins/login-fill";
import { hostMatches } from "../shared/domain";
import {
  codeOf,
  driverCall,
  isChromium,
  listWindows,
  messageOf,
  refusalOf,
  scrubText,
  sh,
  textResult,
} from "./computer-use";
import type {
  ComputerUseResult,
  ComputerUseState,
  DriverArgs,
} from "./computer-use";

export type DesktopFill = {
  value: string;
  label: string;
  browser: string;
};

export type DesktopFills = {
  list(): Promise<Array<DesktopFill>>;
  add(fill: DesktopFill): Promise<void>;
};

type Refusal = { refused: string };

type Target = {
  login: LoginSummary;
  field: LoginField;
  ref: string;
  host: string;
  targetId?: string | undefined;
  tabId?: string | undefined;
};

const UNKNOWN_CHROMIUM = "unknown";

const loose = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);

const tabSchema = z.object({
  tab_id: z.string(),
  url: loose(z.string()),
  active: loose(z.boolean()),
});

const browserStateSchema = z.object({
  target_id: loose(z.string()),
  tabs: loose(z.array(tabSchema)),
  page: loose(z.object({ url: loose(z.string()) })),
  url: loose(z.string()),
});

const refused = (text: string): ComputerUseResult =>
  textResult(`REFUSED: ${text}`, true);

const noLoginFor = (host: string) =>
  `No login of this bot covers ${host}. Say so in your answer, naming ${host}, so the bot can ask the owner for a login.`;

const label = (name: string, field: LoginField) => `[login ${name} ${field}]`;

function pageHost(url: string | undefined) {
  if (!url || !URL.canParse(url)) {
    return;
  }

  return new URL(url).hostname || undefined;
}

function hostOf(url: string): { host: string } | Refusal {
  const host = pageHost(url);
  const secure = URL.canParse(url) && new URL(url).protocol === "https:";

  if (!secure || !host) {
    return {
      refused: `fill_login fills https pages only, and this page is ${url}`,
    };
  }

  return { host };
}

function loginFor(
  logins: Array<LoginSummary>,
  name: string,
  host: string,
): LoginSummary | Refusal {
  const login = logins.find((each) => each.name === name);
  const covering = logins.filter((each) => hostMatches(each.hosts, host));

  if (login && hostMatches(login.hosts, host)) {
    return login;
  }

  if (!covering.length) {
    return { refused: noLoginFor(host) };
  }

  const names = covering.map((each) => each.name).join(", ");

  return {
    refused: login
      ? `login ${name} is for ${login.hosts.join(", ")}, not ${host}; logins for ${host}: ${names}`
      : `this bot has no login ${name}; logins for ${host}: ${names}`,
  };
}

async function livePage(
  state: ComputerUseState,
  targetIdArg: string | undefined,
  tabIdArg: string | undefined,
  context: Context,
): Promise<
  | {
      url: string;
      targetId?: string | undefined;
      tabId?: string | undefined;
    }
  | Refusal
> {
  const stateArgs: DriverArgs = {};

  if (targetIdArg) {
    stateArgs["target_id"] = targetIdArg;
  } else {
    const browser = (await listWindows(state, context)).find(isChromium);

    if (!browser) {
      return { refused: "Chromium is not open" };
    }

    stateArgs["pid"] = browser.pid;
    stateArgs["window_id"] = browser.window_id;
  }

  if (tabIdArg) {
    stateArgs["tab_id"] = tabIdArg;
  }

  const { reply } = await driverCall(
    state,
    "get_browser_state",
    stateArgs,
    context,
  );

  if (refusalOf(reply)) {
    return {
      refused:
        messageOf(reply) ?? codeOf(reply) ?? "could not read browser state",
    };
  }

  const parsed = browserStateSchema.safeParse(reply);

  if (!parsed.success) {
    return { refused: "could not read browser state" };
  }

  const tabs = parsed.data.tabs ?? [];
  const tab = tabIdArg
    ? tabs.find((each) => each.tab_id === tabIdArg)
    : (tabs.find((each) => each.active) ?? tabs[0]);

  const url = tab?.url ?? parsed.data.page?.url ?? parsed.data.url;

  if (!url) {
    return {
      refused: "no active browser page found; open the sign-in page first",
    };
  }

  return {
    url,
    targetId: targetIdArg ?? parsed.data.target_id,
    tabId: tabIdArg ?? tab?.tab_id,
  };
}

async function targetOf(
  state: ComputerUseState,
  logins: LoginFill,
  args: DriverArgs,
  context: Context,
): Promise<Target | Refusal> {
  const loginArg = args["login"];
  const refArg = args["ref"];
  const rawTargetId = args["target_id"];
  const rawTabId = args["tab_id"];
  const loginName = typeof loginArg === "string" ? loginArg : "";
  const field = loginFieldInput.safeParse(args["field"]);
  const ref = typeof refArg === "string" ? refArg : "";
  const targetIdArg = typeof rawTargetId === "string" ? rawTargetId : undefined;
  const tabIdArg = typeof rawTabId === "string" ? rawTabId : undefined;

  if (!loginName || !field.success || !ref) {
    return {
      refused:
        "fill_login needs login, field (username, password, or one_time_code), and ref",
    };
  }

  const page = await livePage(state, targetIdArg, tabIdArg, context);

  if ("refused" in page) {
    return page;
  }

  const host = hostOf(page.url);

  if ("refused" in host) {
    return host;
  }

  const login = loginFor(await logins.list(), loginName, host.host);

  if ("refused" in login) {
    return login;
  }

  return {
    login,
    field: field.data,
    ref,
    host: host.host,
    targetId: page.targetId,
    tabId: page.tabId,
  };
}

async function readValue(logins: LoginFill, target: Target) {
  const read = await logins.read(target.login.name, target.field);

  if ("missing" in read) {
    return { refused: read.missing };
  }

  const at = new Date().toISOString();
  const error = "unreadable" in read ? read.unreadable : null;

  await logins.recordUse(target.login.name, {
    at,
    host: target.host,
    field: target.field,
    error,
  });

  return error === null && "value" in read
    ? read
    : { refused: error ?? "unreadable" };
}

async function remember(state: ComputerUseState, fill: DesktopFill) {
  if (state.filled.has(fill.value) && state.browsers.has(fill.browser)) {
    return;
  }

  await state.fills?.add(fill);
  state.filled.set(fill.value, fill.label);
  state.browsers.add(fill.browser);
}

async function chromiumInstance(state: ComputerUseState, context: Context) {
  const browser = (await listWindows(state, context)).find(isChromium);

  if (!browser) {
    return;
  }

  const started = (
    await sh(state.shell, `ps -o lstart= -p ${browser.pid}`, context)
  ).trim();

  return started ? `${browser.pid} ${started}` : UNKNOWN_CHROMIUM;
}

export async function passwordMayShow(
  state: ComputerUseState,
  context: Context,
) {
  if (!state.browsers.size) {
    return false;
  }

  if (state.browsers.has(UNKNOWN_CHROMIUM)) {
    return true;
  }

  const current = await chromiumInstance(state, context);

  return (
    current === UNKNOWN_CHROMIUM ||
    (current !== undefined && state.browsers.has(current))
  );
}

export async function fillLogin(
  state: ComputerUseState,
  args: DriverArgs,
  context: Context,
): Promise<ComputerUseResult> {
  if (!state.logins) {
    return refused("this bot has no logins here");
  }

  const target = await targetOf(state, state.logins, args, context);

  if ("refused" in target) {
    return refused(target.refused);
  }

  const read = await readValue(state.logins, target);

  if ("refused" in read) {
    return refused(read.refused);
  }

  if (target.field === "password") {
    await remember(state, {
      value: read.value,
      label: label(target.login.name, target.field),
      browser: (await chromiumInstance(state, context)) ?? UNKNOWN_CHROMIUM,
    });
  }

  const { reply } = await driverCall(
    state,
    "browser_type",
    {
      ...(target.targetId && { target_id: target.targetId }),
      ...(target.tabId && { tab_id: target.tabId }),
      ref: target.ref,
      text: read.value,
      replace: true,
    },
    context,
  );

  if (refusalOf(reply)) {
    return textResult(
      scrubText(
        state,
        `REFUSED (${codeOf(reply) ?? "refused"}): ${messageOf(reply) ?? ""}`,
      ),
      true,
    );
  }

  return textResult(
    `filled ${target.field.replaceAll("_", " ")} of login ${target.login.name} on ${target.host}`,
  );
}

export async function restoreFilled(state: ComputerUseState) {
  for (const fill of (await state.fills?.list()) ?? []) {
    state.filled.set(fill.value, fill.label);
    state.browsers.add(fill.browser);
  }
}
