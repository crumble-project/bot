import {
  IconCode,
  IconKey,
  IconLifebuoy,
  IconLock,
  IconLogin2,
  IconMessages,
  IconPhone,
  IconPlug,
  IconSparkles,
  IconUser,
  IconUsers,
  IconVault,
  IconWebhook,
  IconWorld,
} from "@tabler/icons-react";
import type { TablerIcon } from "@tabler/icons-react";

export type SettingsPath =
  | "/settings/general"
  | "/settings/providers"
  | "/settings/web-search"
  | "/settings/credentials"
  | "/settings/logins"
  | "/settings/password-managers"
  | "/settings/integrations"
  | "/settings/message-gateways"
  | "/settings/voice-gateway"
  | "/settings/event-relay"
  | "/settings/rescue"
  | "/settings/skills"
  | "/settings/coding"
  | "/settings/users";

export type SettingsItem = {
  readonly to: SettingsPath;
  readonly label: string;
  readonly icon: TablerIcon;
  readonly admin?: true;
};

export type SettingsGroup = {
  readonly heading: string;
  readonly items: ReadonlyArray<SettingsItem>;
};

const SETTINGS_GROUPS: ReadonlyArray<SettingsGroup> = [
  {
    heading: "Personal",
    items: [{ to: "/settings/general", label: "Account", icon: IconUser }],
  },
  {
    heading: "Models",
    items: [
      { to: "/settings/providers", label: "Providers", icon: IconKey },
      { to: "/settings/web-search", label: "Web search", icon: IconWorld },
    ],
  },
  {
    heading: "Secrets",
    items: [
      { to: "/settings/credentials", label: "Credentials", icon: IconLock },
      { to: "/settings/logins", label: "Logins", icon: IconLogin2 },
      {
        to: "/settings/password-managers",
        label: "1Password",
        icon: IconVault,
      },
    ],
  },
  {
    heading: "Connections",
    items: [
      { to: "/settings/integrations", label: "MCP", icon: IconPlug },
      {
        to: "/settings/message-gateways",
        label: "Discord",
        icon: IconMessages,
      },
      { to: "/settings/voice-gateway", label: "Voice", icon: IconPhone },
      { to: "/settings/event-relay", label: "Event relay", icon: IconWebhook },
      { to: "/settings/rescue", label: "Rescue", icon: IconLifebuoy },
    ],
  },
  {
    heading: "Workspace",
    items: [
      { to: "/settings/skills", label: "Skills", icon: IconSparkles },
      { to: "/settings/coding", label: "Workspaces", icon: IconCode },
      { to: "/settings/users", label: "Users", icon: IconUsers, admin: true },
    ],
  },
];

export const settingsGroups = (admin: boolean): Array<SettingsGroup> =>
  SETTINGS_GROUPS.flatMap((group) => {
    const items = group.items.filter((item) => admin || !item.admin);

    return items.length ? [{ heading: group.heading, items }] : [];
  });

export const settingsSections = (admin: boolean): Array<SettingsItem> =>
  settingsGroups(admin).flatMap((group) => group.items);
