import type { JsonValue } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { Static, TSchema, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "../chat-log/records";
import type { WorkspaceEnv } from "../workspaces/workspace-env";

// Crumble's own tools, which Axon calls as client tools during a bot's turn.

export type BotToolCall = {
  readonly conversationId: ConversationId;
  // Stable for one model call of the tool, also after a restart, so a tool
  // can use it as an idempotency key.
  readonly callId: string;
  readonly env: WorkspaceEnv | undefined;
};

export type BotToolResult<Details extends JsonValue = JsonValue> = {
  // For the model. Omitted: "(no output)".
  readonly output?: ToolResultMessage["content"];
  // For the transcript, when the tool's result is shown in the chat.
  readonly details?: Details;
  readonly isError?: boolean;
};

export type BotTool<
  Parameters extends TSchema = TSchema,
  Details extends JsonValue = JsonValue,
> = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Parameters;
  // Repairs arguments models commonly get wrong; the result is validated
  // against `parameters`.
  prepareArguments?(args: unknown): Static<Parameters>;
  execute(
    args: Static<Parameters>,
    call: BotToolCall,
    context: Context,
  ): Promise<BotToolResult<Details>>;
};

// A prompt section: its text goes into the bot's instructions, wrapped as
// `<key>\n...\n</key>`. Rendered once per turn; undefined leaves it out.
export type BotPromptSection = {
  readonly key: string;
  render(): string | undefined | Promise<string | undefined>;
};

export type BotToolGroup = {
  readonly name: string;
  readonly tools?: ReadonlyArray<BotTool>;
  readonly sections?: ReadonlyArray<BotPromptSection>;
};

// Types `args` from `parameters`.
export const defineBotTool = <
  Parameters extends TSchema,
  Details extends JsonValue = JsonValue,
>(
  tool: BotTool<Parameters, Details>,
): BotTool<Parameters, Details> => tool;
