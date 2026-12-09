import { Fragment, useState } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  IconChevronDown,
  IconChevronRight,
  IconPencil,
} from "@tabler/icons-react";
import { Badge } from "@/components/ui/badge";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn, randomId } from "@/lib/utils";
import { capabilitiesQuery } from "./api";
import type { Bot, BotInput, Capabilities } from "./api";
import { mcpServersQuery } from "@/features/integrations/api";
import type { McpServer } from "@/features/integrations/api";
import { modelsQuery, providersQuery } from "@/features/providers/api";
import type { Provider } from "@/features/providers/api";
import { BotAvatar } from "@/components/bot-avatar";
import {
  isWebSearchProviderId,
  webSearchProviders,
} from "@/features/web-search/web-search";
import { SelectOptions } from "@/components/form-fields";
import { defaultAvatarDefinition } from "@crumble/server/contract/avatar";
import { AvatarEditor } from "@/features/avatars/avatar-editor";
import { CAPABILITIES } from "./capabilities";
import { ReasoningSelect, useReasoningPreview } from "./reasoning";
import type { ThinkingLevel } from "./reasoning";
import { BOT_TOOL } from "@crumble/server/contract/tools";
import {
  MAX_BOT_DESCRIPTION_CHARS,
  MAX_BOT_NAME_CHARS,
  MAX_INSTRUCTIONS_CHARS,
  MAX_MEMORY_CHARS,
} from "@crumble/server/contract/limits";
import { DEFAULT_BOT_INSTRUCTIONS } from "@crumble/server/contract/agents";

const DEFAULT_TOOLS: Array<string> = [
  BOT_TOOL.memory,
  BOT_TOOL.web,
  BOT_TOOL.delegate,
];

const DEFAULT_INSTRUCTIONS = DEFAULT_BOT_INSTRUCTIONS;

const modelsHint = (configured: boolean, modelCount: number) => {
  if (!configured) {
    return "Add an API key or sign in for this provider in Settings to load its models.";
  }

  return modelCount
    ? `${modelCount} models available.`
    : "No models available for this provider.";
};

const webProviderItems = [
  { label: "Account default", value: "default" },
  ...webSearchProviders.map(({ id, name }) => ({ label: name, value: id })),
];

function providerItems(providers: Array<Provider>, current: string) {
  const items = providers.flatMap((each) =>
    each.configured ? [{ label: each.name, value: each.provider }] : [],
  );

  if (!current || items.some((item) => item.value === current)) {
    return items;
  }

  const name = providers.find((each) => each.provider === current)?.name;

  return [
    { label: `${name ?? current} (not set up)`, value: current },
    ...items,
  ];
}

function ProviderSelect({
  id,
  providers,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  providers: Array<Provider>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const items = providerItems(providers, value);

  return (
    <Select
      items={[{ label: placeholder, value: null }, ...items]}
      value={value || null}
      onValueChange={(next) => onChange(next ?? "")}
    >
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectOptions items={items} />
    </Select>
  );
}

function ModelField({
  id,
  provider,
  configured,
  value,
  onChange,
}: {
  id: string;
  provider: string;
  configured: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  const models = useQuery({
    ...modelsQuery(provider),
    enabled: provider !== "",
  });

  const [savedModel] = useState(value);
  const items = (models.data ?? []).map((model) => ({
    label: model.name,
    value: model.id,
  }));
  if (savedModel && !items.some((item) => item.value === savedModel)) {
    items.unshift({ label: savedModel, value: savedModel });
  }
  const placeholder = !provider
    ? "Choose a provider first"
    : models.isFetching && !models.data
      ? "Loading models…"
      : "Select a model";
  const hint =
    models.isFetching && !models.data
      ? "Loading models…"
      : models.isError
        ? "Could not load models. Check this provider in Settings."
        : modelsHint(configured, models.data?.length ?? 0);

  return (
    <>
      <Select
        items={[{ label: placeholder, value: null }, ...items]}
        value={value || null}
        disabled={!provider || items.length === 0}
        onValueChange={(next) => onChange(next ?? "")}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectOptions items={items} />
      </Select>
      <FieldDescription>{hint}</FieldDescription>
    </>
  );
}

function ToggleRow({
  id,
  label,
  description,
  icon,
  checked,
  disabled,
  nested,
  onChange,
}: {
  id: string;
  label: ReactNode;
  description?: string;
  icon?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  nested?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-center gap-3 px-3 py-2.5",
        nested && "bg-muted/30 pl-8",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-2 text-sm">{label}</span>
        {description && (
          <span className="truncate text-xs text-muted-foreground">
            {description}
          </span>
        )}
      </span>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </label>
  );
}

function DisclosureRow({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        className={cn(
          "flex w-full items-center justify-between gap-4 p-3 text-sm transition-colors hover:bg-muted/50",
          open && "border-b bg-muted/30",
        )}
        onClick={() => setOpen(!open)}
      >
        <span className="font-medium">{title}</span>
        <span className="flex items-center gap-1 text-muted-foreground">
          {summary}
          {open ? (
            <IconChevronDown className="size-4" />
          ) : (
            <IconChevronRight className="size-4" />
          )}
        </span>
      </button>
      {open && <div className="flex flex-col divide-y">{children}</div>}
    </div>
  );
}

function initialDetails(
  {
    avatar,
    name = "",
    description = "",
    enabled = true,
    instructions = DEFAULT_INSTRUCTIONS,
    memory = "",
  }: Partial<BotInput> = {},
  botId?: string,
) {
  return {
    avatar: avatar ?? defaultAvatarDefinition(botId || randomId()),
    name,
    description,
    enabled,
    instructions,
    memory,
  };
}

function useBotDetails(
  initial: BotInput | undefined,
  botId: string | undefined,
) {
  const [details, setDetails] = useState(() => initialDetails(initial, botId));

  const change = (next: Partial<typeof details>) =>
    setDetails((current) => ({ ...current, ...next }));

  return { ...details, change };
}

function useBotModel(
  initial: BotInput | undefined,
  providers: Array<Provider>,
) {
  const [provider, setProvider] = useState(
    initial?.provider ??
      providers.find((each) => each.configured)?.provider ??
      "",
  );

  const [model, setModel] = useState(initial?.model ?? "");

  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(
    initial?.inference?.thinkingLevel ?? "off",
  );

  const { options, level, previewReady, previewError, retryPreview } =
    useReasoningPreview(provider, model, thinkingLevel);

  return {
    provider,
    setProvider,
    model,
    setModel,
    options,
    level,
    previewReady,
    previewError,
    retryPreview,
    setThinkingLevel,
  };
}

function initialAccess({
  tools = DEFAULT_TOOLS,
  mcpServers = [],
  webSearchProvider = null,
  desktopModel,
}: Partial<BotInput> = {}) {
  return {
    tools,
    mcpServers,
    webSearchProvider,
    desktopProvider: desktopModel?.provider ?? "",
    desktopModel: desktopModel?.model ?? "",
  };
}

function useBotAccess(initial?: BotInput) {
  const start = initialAccess(initial);
  const [tools, setTools] = useState<Array<string>>(start.tools);
  const [mcpServers, setMcpServers] = useState<Array<string>>(start.mcpServers);

  const [webSearchProvider, setWebSearchProvider] = useState(
    start.webSearchProvider,
  );

  const [desktopProvider, setDesktopProvider] = useState(start.desktopProvider);
  const [desktopModel, setDesktopModel] = useState(start.desktopModel);

  return {
    tools,
    setTools,
    mcpServers,
    setMcpServers,
    webSearchProvider,
    setWebSearchProvider,
    desktopProvider,
    setDesktopProvider,
    desktopModel,
    setDesktopModel,
  };
}

function toggle(list: Array<string>, item: string, on: boolean) {
  return on
    ? [...new Set([...list, item])]
    : list.filter((each) => each !== item);
}

function isConfigured(providers: Array<Provider>, id: string) {
  return providers.find((each) => each.provider === id)?.configured ?? false;
}

function AvatarPicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: Bot["avatar"];
  onChange: (value: Bot["avatar"]) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label="Change avatar"
            className="relative shrink-0 rounded-3xl p-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        }
      >
        <BotAvatar bot={{ id, avatar: value }} size={96} live />
        <span className="absolute -right-1 -bottom-1 rounded-full bg-background p-2">
          <IconPencil className="size-4" />
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[80dvh] w-[min(30rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <AvatarEditor value={value} onChange={onChange} />
      </PopoverContent>
    </Popover>
  );
}

function DesktopModelFields({
  providers,
  access,
}: {
  providers: Array<Provider>;
  access: ReturnType<typeof useBotAccess>;
}) {
  const { desktopProvider, setDesktopProvider, desktopModel, setDesktopModel } =
    access;

  return (
    <div className="grid gap-4 bg-muted/30 py-3 pr-3 pl-8 sm:grid-cols-2">
      <Field>
        <FieldLabel htmlFor="desktop-provider">Desktop job provider</FieldLabel>
        <ProviderSelect
          id="desktop-provider"
          providers={providers}
          value={desktopProvider}
          placeholder="Same as the bot"
          onChange={(next) => {
            setDesktopProvider(next);
            setDesktopModel("");
          }}
        />
      </Field>
      {desktopProvider && (
        <Field>
          <FieldLabel htmlFor="desktop-model">Desktop job model</FieldLabel>
          <ModelField
            key={desktopProvider}
            id="desktop-model"
            provider={desktopProvider}
            configured={isConfigured(providers, desktopProvider)}
            value={desktopModel}
            onChange={setDesktopModel}
          />
        </Field>
      )}
    </div>
  );
}

function CapabilitiesSection({
  initial,
  capabilities,
  providers,
  access,
}: {
  initial: BotInput | undefined;
  capabilities: Capabilities | undefined;
  providers: Array<Provider>;
  access: ReturnType<typeof useBotAccess>;
}) {
  const { tools, setTools } = access;
  const has = (tool: string) => tools.includes(tool);

  const shownCapabilities = CAPABILITIES.filter(
    ({ tool }) =>
      (tool !== BOT_TOOL.coding && tool !== BOT_TOOL.desktop) ||
      capabilities?.[tool] ||
      initial?.tools?.includes(tool),
  );

  return (
    <DisclosureRow
      title="Capabilities"
      summary={`${shownCapabilities.filter(({ tool }) => has(tool)).length} of ${shownCapabilities.length} on`}
    >
      {shownCapabilities.map((capability) => (
        <Fragment key={capability.tool}>
          <ToggleRow
            id={`tool-${capability.tool}`}
            label={capability.label}
            description={capability.help}
            checked={has(capability.tool)}
            onChange={(on) => setTools(toggle(tools, capability.tool, on))}
          />
          {capability.tool === BOT_TOOL.desktop && has(BOT_TOOL.desktop) && (
            <DesktopModelFields providers={providers} access={access} />
          )}
        </Fragment>
      ))}
    </DisclosureRow>
  );
}

function IntegrationsSection({
  botId,
  servers,
  value,
  onChange,
}: {
  botId: string | undefined;
  servers: Array<McpServer>;
  value: Array<string>;
  onChange: (servers: Array<string>) => void;
}) {
  const usableServers = servers.filter(
    (server) => server.agentId === null || server.agentId === botId,
  );

  const on = new Set(value);

  return (
    <DisclosureRow
      title="Integrations"
      summary={
        usableServers.length === 0
          ? "None set up"
          : `${usableServers.filter((server) => on.has(server.id)).length} of ${usableServers.length} on`
      }
    >
      {usableServers.map((server) => (
        <ToggleRow
          key={server.id}
          id={`mcp-${server.id}`}
          label={
            <>
              {server.name}
              {server.agentId && <Badge variant="outline">Only this bot</Badge>}
              {!server.enabled && <Badge variant="outline">Off</Badge>}
            </>
          }
          description={server.url}
          disabled={!server.enabled}
          checked={on.has(server.id)}
          onChange={(on) => onChange(toggle(value, server.id, on))}
        />
      ))}
      {usableServers.length === 0 && (
        <p className="p-3 text-sm text-muted-foreground">
          Add an MCP server under{" "}
          <Link to="/settings/integrations" className="underline">
            Integrations
          </Link>{" "}
          to give bots its tools.
        </p>
      )}
    </DisclosureRow>
  );
}

function ProviderField({
  providers,
  selection: { provider, setProvider, setModel },
}: {
  providers: Array<Provider>;
  selection: ReturnType<typeof useBotModel>;
}) {
  const configured = providers.some((each) => each.configured);

  if (providers.length <= 1) {
    return configured ? null : (
      <FieldDescription>
        Soma is not connected yet.{" "}
        <Link to="/settings/providers" className="underline">
          Connect it in Settings
        </Link>
        .
      </FieldDescription>
    );
  }

  return (
    <Field>
      <FieldLabel htmlFor="provider">Provider</FieldLabel>
      <ProviderSelect
        id="provider"
        providers={providers}
        value={provider}
        placeholder="Choose a provider"
        onChange={(next) => {
          setProvider(next);
          setModel("");
        }}
      />
      {!configured && (
        <FieldDescription>
          No provider is set up yet.{" "}
          <Link to="/settings/providers" className="underline">
            Add one in Settings
          </Link>
          .
        </FieldDescription>
      )}
    </Field>
  );
}

function ModelSettings({
  providers,
  selection,
}: {
  providers: Array<Provider>;
  selection: ReturnType<typeof useBotModel>;
}) {
  const {
    provider,
    model,
    setModel,
    options,
    level,
    setThinkingLevel,
    previewReady,
    previewError,
    retryPreview,
  } = selection;

  return (
    <FieldSet>
      <FieldLegend className="sr-only">Model</FieldLegend>
      <FieldGroup
        className={cn(
          "grid gap-4",
          options.length > 1 ? "sm:grid-cols-[1fr_1fr_9rem]" : "sm:grid-cols-2",
        )}
      >
        <ProviderField providers={providers} selection={selection} />
        <Field>
          <FieldLabel htmlFor="model">Model</FieldLabel>
          <ModelField
            key={provider}
            id="model"
            provider={provider}
            configured={isConfigured(providers, provider)}
            value={model}
            onChange={setModel}
          />
        </Field>
        {options.length > 1 && (
          <Field>
            <FieldLabel htmlFor="thinking-level">Reasoning</FieldLabel>
            <ReasoningSelect
              id="thinking-level"
              options={options}
              value={level}
              onChange={setThinkingLevel}
            />
          </Field>
        )}
      </FieldGroup>
      {provider && model.trim() && !previewReady && (
        <FieldDescription role={previewError ? "alert" : "status"}>
          {previewError ? (
            <>
              Could not load reasoning options.{" "}
              <button
                type="button"
                className="underline"
                onClick={retryPreview}
              >
                Retry
              </button>
            </>
          ) : (
            "Loading reasoning options…"
          )}
        </FieldDescription>
      )}
    </FieldSet>
  );
}

function BotIdentityFields({
  botId,
  details,
  failed,
}: {
  botId: string | undefined;
  details: ReturnType<typeof useBotDetails>;
  failed: boolean;
}) {
  const { avatar, name, description, change } = details;

  return (
    <div className="flex items-start gap-6">
      <AvatarPicker
        id={botId ?? ""}
        value={avatar}
        onChange={(next) => change({ avatar: next })}
      />

      <FieldGroup className="flex-1 gap-4">
        <Field data-invalid={(failed && !name.trim()) || undefined}>
          <FieldLabel htmlFor="name">Name</FieldLabel>
          <Input
            id="name"
            required
            maxLength={MAX_BOT_NAME_CHARS}
            value={name}
            onChange={(event) => change({ name: event.target.value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="description">Description</FieldLabel>
          <Input
            id="description"
            maxLength={MAX_BOT_DESCRIPTION_CHARS}
            placeholder="What this bot is for"
            value={description}
            onChange={(event) => change({ description: event.target.value })}
          />
        </Field>
      </FieldGroup>
    </div>
  );
}

function botInput(
  initial: BotInput | undefined,
  details: ReturnType<typeof useBotDetails>,
  selection: ReturnType<typeof useBotModel>,
  access: ReturnType<typeof useBotAccess>,
): BotInput {
  const { avatar, name, description, instructions, memory, enabled } = details;

  const { provider, model, level } = selection;
  const { tools, mcpServers, desktopProvider, desktopModel } = access;

  return {
    name: name.trim(),
    description,
    instructions,
    memory,
    avatar,
    enabled,
    provider,
    model: model.trim(),
    inference: { ...initial?.inference, thinkingLevel: level },
    tools,
    webSearchProvider: access.webSearchProvider,
    mcpServers: [...mcpServers].sort(),
    desktopModel:
      desktopProvider && desktopModel.trim()
        ? { provider: desktopProvider, model: desktopModel.trim() }
        : undefined,
  };
}

function BotSettingsLinks({ botId }: { botId: string | undefined }) {
  return (
    <>
      <Link
        to="/settings/skills"
        className="flex items-center justify-between gap-4 p-3 text-sm transition-colors hover:bg-muted/50"
      >
        <span className="font-medium">Skills</span>
        <span className="flex items-center gap-1 text-muted-foreground">
          Manage in Settings <IconChevronRight className="size-4" />
        </span>
      </Link>
      {botId && (
        <Link
          to="/settings/credentials"
          search={{ bot: botId }}
          className="flex items-center justify-between gap-4 p-3 text-sm transition-colors hover:bg-muted/50"
        >
          <span className="font-medium">Credentials</span>
          <span className="flex items-center gap-1 text-muted-foreground">
            Manage in Settings <IconChevronRight className="size-4" />
          </span>
        </Link>
      )}
    </>
  );
}

function BotEnabledField({
  formId,
  enabled,
  onEnabledChange,
}: {
  formId: string;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
}) {
  return (
    <Field orientation="horizontal" className="p-3">
      <FieldContent>
        <FieldLabel htmlFor={`${formId}-enabled`}>Enabled</FieldLabel>
        <FieldDescription>
          A paused bot keeps its chat but takes no new work. Pausing stops what
          it is doing.
        </FieldDescription>
      </FieldContent>
      <Switch
        id={`${formId}-enabled`}
        checked={enabled}
        onCheckedChange={onEnabledChange}
      />
    </Field>
  );
}

function InstructionsField({
  formId,
  details,
}: {
  formId: string;
  details: ReturnType<typeof useBotDetails>;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={`${formId}-instructions`}>Instructions</FieldLabel>
      <Textarea
        id={`${formId}-instructions`}
        className="min-h-32"
        maxLength={MAX_INSTRUCTIONS_CHARS}
        value={details.instructions}
        onChange={(event) =>
          details.change({ instructions: event.target.value })
        }
      />
    </Field>
  );
}

function MemoryField({
  formId,
  details,
}: {
  formId: string;
  details: ReturnType<typeof useBotDetails>;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={`${formId}-memory`}>Memory</FieldLabel>
      <Textarea
        id={`${formId}-memory`}
        className="min-h-32 font-mono text-sm"
        maxLength={MAX_MEMORY_CHARS}
        placeholder="Markdown notes this bot remembers across chats."
        value={details.memory}
        onChange={(event) => details.change({ memory: event.target.value })}
      />
      <FieldDescription>
        A markdown note loaded into the bot&apos;s prompt. When Memory is on,
        the bot can update it itself.
      </FieldDescription>
    </Field>
  );
}

function WebSearchProviderField({
  formId,
  access,
}: {
  formId: string;
  access: ReturnType<typeof useBotAccess>;
}) {
  return (
    <Field className="p-3">
      <FieldLabel htmlFor={`${formId}-web-provider`}>
        Web search provider
      </FieldLabel>
      <Select
        items={webProviderItems}
        value={access.webSearchProvider ?? "default"}
        onValueChange={(value) =>
          access.setWebSearchProvider(
            value && isWebSearchProviderId(value) ? value : null,
          )
        }
      >
        <SelectTrigger id={`${formId}-web-provider`} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectOptions items={webProviderItems} />
      </Select>
      <FieldDescription>
        Manage the default and Exa key in Settings → Web search.
      </FieldDescription>
    </Field>
  );
}

function BotFieldSections({
  initial,
  botId,
  formId,
  details,
  selection,
  access,
  providers,
  capabilities,
  servers,
  includeSettingsLinks,
  failed,
}: {
  initial: BotInput | undefined;
  botId: string | undefined;
  formId: string;
  details: ReturnType<typeof useBotDetails>;
  selection: ReturnType<typeof useBotModel>;
  access: ReturnType<typeof useBotAccess>;
  providers: Array<Provider>;
  capabilities: Capabilities | undefined;
  servers: Array<McpServer>;
  includeSettingsLinks: boolean;
  failed: boolean;
}) {
  return (
    <>
      <BotIdentityFields botId={botId} details={details} failed={failed} />
      <ModelSettings providers={providers} selection={selection} />
      <InstructionsField formId={formId} details={details} />
      <MemoryField formId={formId} details={details} />
      <div className="flex flex-col divide-y rounded-lg border">
        <CapabilitiesSection
          initial={initial}
          capabilities={capabilities}
          providers={providers}
          access={access}
        />
        {access.tools.includes(BOT_TOOL.web) && (
          <WebSearchProviderField formId={formId} access={access} />
        )}
        <IntegrationsSection
          botId={botId}
          servers={servers}
          value={access.mcpServers}
          onChange={access.setMcpServers}
        />
        {includeSettingsLinks && <BotSettingsLinks botId={botId} />}
        <BotEnabledField
          formId={formId}
          enabled={details.enabled}
          onEnabledChange={(enabled) => details.change({ enabled })}
        />
      </div>
    </>
  );
}

export function useBotFields(initial?: BotInput, botId?: string) {
  const providers = useQuery(providersQuery).data ?? [];
  const details = useBotDetails(initial, botId);
  const selection = useBotModel(initial, providers);
  const access = useBotAccess(initial);

  const invalid =
    !details.name.trim() ||
    !selection.provider ||
    !selection.model.trim() ||
    !selection.previewReady;

  return {
    initial,
    botId,
    providers,
    details,
    selection,
    access,
    invalid,
    value: () => botInput(initial, details, selection, access),
  };
}

export function BotFields({
  fields: { initial, botId, providers, details, selection, access, invalid },
  onSubmit,
  formId,
  failed = false,
  includeSettingsLinks = false,
}: {
  fields: ReturnType<typeof useBotFields>;
  onSubmit?: (input: BotInput) => void;
  formId: string;
  failed?: boolean;
  includeSettingsLinks?: boolean;
}) {
  const capabilities = useQuery(capabilitiesQuery).data;
  const servers = useQuery(mcpServersQuery).data ?? [];
  const sections = (
    <BotFieldSections
      initial={initial}
      botId={botId}
      formId={formId}
      details={details}
      selection={selection}
      access={access}
      providers={providers}
      capabilities={capabilities}
      servers={servers}
      includeSettingsLinks={includeSettingsLinks}
      failed={failed}
    />
  );

  if (!onSubmit) {
    return <div className="flex flex-col gap-8">{sections}</div>;
  }

  return (
    <form
      id={formId}
      className="flex flex-col gap-8"
      onSubmit={(event) => {
        event.preventDefault();

        if (!invalid) {
          onSubmit(botInput(initial, details, selection, access));
        }
      }}
    >
      {sections}
    </form>
  );
}
