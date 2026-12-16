export const DESKTOP_SCREENSHOT_TOOL_NAME = "desktop_screenshot";
export const COMPUTER_USE_TOOL_NAME = "computer_use";
export const ASK_OWNER_TOOL_NAME = "ask_owner";
export const REQUEST_CREDENTIAL_TOOL_NAME = "request_credential";
export const REQUEST_LOGIN_TOOL_NAME = "request_login";
export const REQUEST_BOT_TOOL_NAME = "request_bot";
export const REACTION_TOOL_NAME = "react";
export const MARK_QUESTION_TOOL_NAME = "mark_question";
export const PASS_TOOL_NAME = "pass";
export const DISPLAY_TOOL_NAME = "show";
export const SEND_FILE_TOOL = "send_file";
export const WORKSPACE_PACKAGES_TOOL = "workspace_packages";
export const WEB_SEARCH_TOOL_NAME = "web_search";
export const WEB_EXTRACT_TOOL_NAME = "web_extract";
export const HISTORY_SEARCH_TOOL_NAME = "history_search";
export const HISTORY_READ_TOOL_NAME = "history_read";

export const SCHEDULE_TOOL_NAME = "schedule";
export const EVENT_PAYLOAD_TOOL_NAME = "event_payload";

export const mcpToolPrefix = (serverId: string) =>
  `mcp_${serverId.replaceAll("-", "").slice(0, 8)}_`;

export const isMcpTool = (name: string) => /^(mcp(?:[_:/-]|$))/i.test(name);

export const JOB_FAILURE_EVENT = "job-failure";

export const BOT_TOOL = {
  memory: "memory",
  web: "web",
  delegate: "delegate",
  createBots: "create_bots",
  schedule: "schedule",
  codemode: "codemode",
} as const;

export const STANDARD_TOOLS = [BOT_TOOL.schedule, BOT_TOOL.codemode];
