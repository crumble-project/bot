import { useState } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { Badge } from "@/components/ui/badge";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { cn, randomId } from "@/lib/utils";
import { capabilitiesQuery } from "./api";
import type { BotInput, Capabilities } from "./api";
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
import { ReasoningSelect, useReasoningPreview } from "./reasoning";
import type { ThinkingLevel } from "./reasoning";
import {
  MAX_BOT_DESCRIPTION_CHARS,
  MAX_BOT_NAME_CHARS,
  MAX_INSTRUCTIONS_CHARS,
  MAX_MEMORY_CHARS,
} from "@crumble/server/contract/limits";
import { DEFAULT_BOT_INSTRUCTIONS } from "@crumble/server/contract/agents";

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
          <span className="text-xs text-pretty break-words text-muted-foreground">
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
  mcpServers = [],
  webSearchProvider = null,
  desktopModel,
}: Partial<BotInput> = {}) {
  return {
    mcpServers,
    webSearchProvider,
    desktopProvider: desktopModel?.provider ?? "",
    desktopModel: desktopModel?.model ?? "",
  };
}

function useBotAccess(initial?: BotInput) {
  const start = initialAccess(initial);
  const [mcpServers, setMcpServers] = useState<Array<string>>(start.mcpServers);

  const [webSearchProvider, setWebSearchProvider] = useState(
    start.webSearchProvider,
  );

  const [desktopProvider, setDesktopProvider] = useState(start.desktopProvider);
  const [desktopModel, setDesktopModel] = useState(start.desktopModel);

  return {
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
    <div className="flex flex-col gap-4 bg-muted/30 py-3 pr-3 pl-8">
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
      <FieldLegend variant="label" className="sr-only">
        Model
      </FieldLegend>
      <FieldGroup className="grid gap-4 @md/field-group:grid-cols-2">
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
  invalid,
  actions,
}: {
  botId: string | undefined;
  details: ReturnType<typeof useBotDetails>;
  invalid: boolean;
  actions: ReactNode;
}) {
  const { avatar, name, change } = details;

  return (
    <div className="flex items-center gap-3">
      <div
        role="img"
        aria-label="Bot avatar"
        className="grid size-12 shrink-0 place-items-center rounded-xl bg-muted/50"
      >
        <BotAvatar bot={{ id: botId ?? "", avatar }} size={40} live />
      </div>
      <Field className="min-w-0 flex-1" data-invalid={invalid || undefined}>
        <FieldLabel htmlFor="name" className="sr-only">
          Name
        </FieldLabel>
        <Input
          id="name"
          required
          placeholder="Name"
          maxLength={MAX_BOT_NAME_CHARS}
          aria-invalid={invalid || undefined}
          className="h-10 font-heading text-lg font-semibold md:text-lg"
          value={name}
          onChange={(event) => change({ name: event.target.value })}
        />
      </Field>
      {actions && (
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      )}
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
  const { mcpServers, desktopProvider, desktopModel } = access;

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
    <Field orientation="horizontal" className="items-start! p-3">
      <Switch
        id={`${formId}-enabled`}
        checked={enabled}
        onCheckedChange={onEnabledChange}
      />
      <FieldContent>
        <FieldLabel htmlFor={`${formId}-enabled`}>Enabled</FieldLabel>
        <FieldDescription>
          A paused bot keeps its chat but takes no new work. Pausing stops what
          it is doing.
        </FieldDescription>
      </FieldContent>
    </Field>
  );
}

function DescriptionField({
  formId,
  details,
}: {
  formId: string;
  details: ReturnType<typeof useBotDetails>;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={`${formId}-description`} className="text-base">
        Description
      </FieldLabel>
      <Input
        id={`${formId}-description`}
        maxLength={MAX_BOT_DESCRIPTION_CHARS}
        placeholder="What this bot is for"
        value={details.description}
        onChange={(event) =>
          details.change({ description: event.target.value })
        }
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
      <FieldLabel htmlFor={`${formId}-instructions`} className="text-base">
        Instructions
      </FieldLabel>
      <FieldDescription>
        The bot reads these instructions from <code>SOUL.md</code> at the start
        of every turn.
      </FieldDescription>
      <Textarea
        id={`${formId}-instructions`}
        className="max-h-[60vh] min-h-24 overflow-y-auto leading-relaxed"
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
      <FieldLabel htmlFor={`${formId}-memory`} className="text-base">
        Memory
      </FieldLabel>
      <FieldDescription>
        The bot reads and updates this note in its <code>MEMORY.md</code> file.
      </FieldDescription>
      <Textarea
        id={`${formId}-memory`}
        className="max-h-[60vh] min-h-24 overflow-y-auto font-mono text-sm"
        maxLength={MAX_MEMORY_CHARS}
        placeholder="Markdown notes this bot remembers across chats."
        value={details.memory}
        onChange={(event) => details.change({ memory: event.target.value })}
      />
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

type BotTab = "profile" | "setup";

function setupProblems(fields: ReturnType<typeof useBotFields>) {
  const { selection } = fields;

  if (!selection.provider) {
    return ["Choose a provider on the Setup tab."];
  }

  if (!selection.model.trim()) {
    return ["Choose a model on the Setup tab."];
  }

  if (!selection.previewReady) {
    return [
      selection.previewError
        ? "Reasoning options could not load. Retry on the Setup tab."
        : "Reasoning options are still loading. Try again in a moment.",
    ];
  }

  return [];
}

function BotFieldSections({
  fields: { botId, providers, details, selection, access },
  formId,
  capabilities,
  servers,
  includeSettingsLinks,
  tab,
  onTabChange,
}: {
  fields: ReturnType<typeof useBotFields>;
  formId: string;
  capabilities: Capabilities | undefined;
  servers: Array<McpServer>;
  includeSettingsLinks: boolean;
  tab: BotTab;
  onTabChange: (tab: BotTab) => void;
}) {
  return (
    <Tabs
      value={tab}
      onValueChange={(next) =>
        onTabChange(next === "setup" ? "setup" : "profile")
      }
    >
      <TabsList variant="line">
        <TabsTrigger type="button" value="profile">
          Profile
        </TabsTrigger>
        <TabsTrigger type="button" value="setup">
          Setup
        </TabsTrigger>
      </TabsList>
      <TabsContent
        keepMounted
        value="profile"
        className="flex min-w-0 flex-col gap-6 pt-4"
      >
        <DescriptionField formId={formId} details={details} />
        <InstructionsField formId={formId} details={details} />
        <MemoryField formId={formId} details={details} />
      </TabsContent>
      <TabsContent
        keepMounted
        value="setup"
        className="flex min-w-0 flex-col gap-5 pt-4"
      >
        <ModelSettings providers={providers} selection={selection} />
        <div className="flex flex-col divide-y rounded-lg border">
          <BotEnabledField
            formId={formId}
            enabled={details.enabled}
            onEnabledChange={(next) => details.change({ enabled: next })}
          />
          {capabilities?.desktop && (
            <DesktopModelFields providers={providers} access={access} />
          )}
          <WebSearchProviderField formId={formId} access={access} />
          <IntegrationsSection
            botId={botId}
            servers={servers}
            value={access.mcpServers}
            onChange={access.setMcpServers}
          />
          {includeSettingsLinks && <BotSettingsLinks botId={botId} />}
        </div>
      </TabsContent>
    </Tabs>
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

  return { initial, botId, providers, details, selection, access, invalid };
}

export function BotFields({
  fields,
  onSubmit,
  formId,
  actions,
  failed = false,
  includeSettingsLinks = false,
}: {
  fields: ReturnType<typeof useBotFields>;
  onSubmit: (input: BotInput) => void;
  formId: string;
  actions?: ReactNode;
  failed?: boolean;
  includeSettingsLinks?: boolean;
}) {
  const capabilities = useQuery(capabilitiesQuery).data;
  const servers = useQuery(mcpServersQuery).data ?? [];
  const [tab, setTab] = useState<BotTab>("profile");
  const [attempted, setAttempted] = useState(false);
  const { initial, details, selection, access } = fields;
  const nameMissing = !details.name.trim();
  const problems = [
    ...(nameMissing ? ["Give the bot a name."] : []),
    ...setupProblems(fields),
  ];

  return (
    <form
      id={formId}
      noValidate
      className="@container/bot-form flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();

        if (problems.length > 0) {
          setAttempted(true);

          if (!nameMissing) {
            setTab("setup");
          }

          return;
        }

        onSubmit(botInput(initial, details, selection, access));
      }}
    >
      <BotIdentityFields
        botId={fields.botId}
        details={details}
        invalid={(failed || attempted) && nameMissing}
        actions={actions}
      />
      {attempted && problems.length > 0 && (
        <FieldError>
          {problems.map((problem) => (
            <span key={problem} className="block">
              {problem}
            </span>
          ))}
        </FieldError>
      )}
      <BotFieldSections
        fields={fields}
        formId={formId}
        capabilities={capabilities}
        servers={servers}
        includeSettingsLinks={includeSettingsLinks}
        tab={tab}
        onTabChange={setTab}
      />
    </form>
  );
}
