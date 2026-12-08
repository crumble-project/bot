import { useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { IconKey, IconTrash } from "@tabler/icons-react";
import { EditorSheet } from "@/components/form-fields";
import {
  SecretSourceField,
  useConnectedPasswordManagers,
  useSecretDraft,
} from "@/features/password-managers/secret-source-field";
import type { SecretInput } from "@/features/password-managers/secret-source-field";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  RowMenu,
  Section,
  SettingRow,
  StatusDot,
  Page,
} from "@/components/page";
import { send } from "@/lib/api";
import { invalidateSecrets } from "@/features/password-managers/api";
import type { PasswordManager } from "@/features/password-managers/api";
import {
  providersQuery,
  providerPath,
  invalidateProviders,
  usageQuery,
} from "./api";
import type { Provider } from "./api";
import { ProviderTile } from "./provider-tile";
import { UsageView } from "./usage";
import { SomaLogin } from "./soma-login";

function keyStatus(provider: Provider, managers: Array<PasswordManager>) {
  if (!provider.apiKey.passwordManager) {
    return "Connected";
  }

  const manager = managers.find(
    (item) => item.id === provider.apiKey.passwordManager,
  );

  return `Token in ${manager?.name ?? "a password manager"}`;
}

function status(provider: Provider, managers: Array<PasswordManager>) {
  if (provider.credentialType === "api_key") {
    return keyStatus(provider, managers);
  }

  if (provider.configured) {
    return "From environment";
  }

  return null;
}

type ProviderKeySave =
  | (SecretInput & { baseUrl?: string })
  | { baseUrl: string };

function useProviderCredential(provider: Provider) {
  const [editing, setEditing] = useState(false);
  const path = providerPath(provider.provider);

  const save = useMutation({
    mutationFn: (body: ProviderKeySave | null) =>
      body === null
        ? send<"deleteProvider">(path, "DELETE")
        : send<"putProvider">(path, "PUT", body),
    onSuccess: async () => {
      setEditing(false);
      await Promise.all([invalidateProviders(), invalidateSecrets()]);

      save.reset();
    },
  });

  return { editing, setEditing, save };
}

type ProviderCredential = ReturnType<typeof useProviderCredential>;

function ProviderActions({
  provider,
  credential,
}: {
  provider: Provider;
  credential: ProviderCredential;
}) {
  const { editing, setEditing, save } = credential;

  if (!provider.credentialType) {
    return editing ? null : (
      <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
        {provider.requiresBaseUrl ? "Connect" : "Add key"}
      </Button>
    );
  }

  return (
    <RowMenu>
      {!editing && (
        <DropdownMenuItem onClick={() => setEditing(true)}>
          <IconKey />
          {provider.provider === "soma"
            ? "Reconnect"
            : provider.requiresBaseUrl
              ? "Edit connection"
              : "Replace key"}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        variant="destructive"
        disabled={save.isPending}
        onClick={() => save.mutate(null)}
      >
        <IconTrash />
        Disconnect
      </DropdownMenuItem>
    </RowMenu>
  );
}

function ProviderRow({ provider }: { provider: Provider }) {
  const credential = useProviderCredential(provider);
  const managers = useConnectedPasswordManagers();
  const label = status(provider, managers);

  return (
    <div className="flex flex-col">
      <SettingRow
        tile={<ProviderTile provider={provider} />}
        title={
          <>
            <span className="truncate">{provider.name}</span>
            {label && (
              <span className="font-normal">
                <StatusDot on={provider.configured} label={label} />
              </span>
            )}
          </>
        }
        description={provider.baseUrl ?? undefined}
      >
        <ProviderActions provider={provider} credential={credential} />
      </SettingRow>
      {credential.editing &&
        (provider.provider === "soma" ? (
          <SomaLogin
            baseUrl={provider.baseUrl ?? ""}
            onClose={() => {
              credential.setEditing(false);
              credential.save.reset();
            }}
          />
        ) : (
          <ProviderKeySheet provider={provider} credential={credential} />
        ))}
      {credential.save.isError && !credential.editing && (
        <div className="flex flex-col gap-2 px-3 pb-3 pl-14">
          <FieldError>{credential.save.error?.message}</FieldError>
        </div>
      )}
    </div>
  );
}

function ProviderKeySheet({
  provider,
  credential,
}: {
  provider: Provider;
  credential: ProviderCredential;
}) {
  const key = useSecretDraft(provider.apiKey);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
  const trimmedUrl = baseUrl.trim();
  const urlChanged =
    provider.requiresBaseUrl && trimmedUrl !== (provider.baseUrl ?? "");
  const hasUrl = !provider.requiresBaseUrl || trimmedUrl.length > 0;
  const hasKey =
    key.input !== undefined ||
    (provider.requiresBaseUrl && provider.apiKey.configured);
  const canSubmit =
    hasUrl &&
    hasKey &&
    (key.changed || urlChanged) &&
    !credential.save.isPending;

  const submit = () => {
    if (!canSubmit) {
      return;
    }

    if (key.input) {
      credential.save.mutate({
        ...key.input,
        ...(provider.requiresBaseUrl && { baseUrl: trimmedUrl }),
      });

      return;
    }

    if (provider.requiresBaseUrl && trimmedUrl) {
      credential.save.mutate({ baseUrl: trimmedUrl });
    }
  };

  return (
    <EditorSheet
      title={
        provider.requiresBaseUrl
          ? `${provider.credentialType === "api_key" ? "Edit" : "Connect"} ${provider.name}`
          : `${provider.credentialType === "api_key" ? "Replace" : "Add"} ${provider.name} API key`
      }
      error={credential.save.error?.message}
      submitLabel="Save"
      submitDisabled={!canSubmit}
      onSubmit={submit}
      onClose={() => {
        credential.setEditing(false);
        credential.save.reset();
      }}
    >
      {provider.requiresBaseUrl && (
        <Field>
          <FieldLabel htmlFor={`provider-url-${provider.provider}`}>
            Server URL
          </FieldLabel>
          <Input
            id={`provider-url-${provider.provider}`}
            type="url"
            value={baseUrl}
            placeholder="http://127.0.0.1:7662"
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </Field>
      )}
      <SecretSourceField
        id={`provider-key-${provider.provider}`}
        label={provider.requiresBaseUrl ? "Token" : "API key"}
        {...key.field}
        valuePlaceholder={provider.requiresBaseUrl ? "Soma token" : "API key"}
      />
    </EditorSheet>
  );
}

type ProvidersView = "setup" | "usage";

function ProvidersTabs({
  view,
  onView,
}: {
  view: ProvidersView;
  onView: (view: ProvidersView) => void;
}) {
  return (
    <Tabs
      value={view}
      onValueChange={(value) => onView(value === "usage" ? "usage" : "setup")}
    >
      <TabsList>
        <TabsTrigger value="setup">Setup</TabsTrigger>
        <TabsTrigger value="usage">Usage</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

export function ProvidersSettings() {
  const providers = useQuery(providersQuery);
  const [view, setView] = useState<ProvidersView>("setup");
  const usage = useQuery({ ...usageQuery, enabled: view === "usage" });
  const refreshed = view === "usage" ? usage : providers;

  return (
    <Page
      title="Providers"
      onRefresh={() => void refreshed.refetch()}
      refreshing={refreshed.isFetching}
    >
      {view === "usage" ? (
        <>
          <ProvidersTabs view={view} onView={setView} />
          <UsageView usage={usage} providers={providers.data ?? []} />
        </>
      ) : (
        <ProvidersSetup
          providers={providers}
          tabs={<ProvidersTabs view={view} onView={setView} />}
        />
      )}
    </Page>
  );
}

function ProvidersSetup({
  providers,
  tabs,
}: {
  providers: UseQueryResult<Array<Provider>>;
  tabs: ReactNode;
}) {
  const list = providers.data ?? [];

  return (
    <>
      <div className="flex items-center gap-2">{tabs}</div>
      {providers.isPending && <Skeleton className="h-40 rounded-xl" />}
      {providers.isError && <FieldError>{providers.error.message}</FieldError>}
      {list.length > 0 && (
        <Section
          title="Model provider"
          description="Connect a Soma server so your bots can access its configured models. Credentials are stored encrypted on the server and shared by every bot."
        >
          {list.map((provider) => (
            <ProviderRow key={provider.provider} provider={provider} />
          ))}
        </Section>
      )}
    </>
  );
}
