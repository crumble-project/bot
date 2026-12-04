import { useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  IconChevronRight,
  IconPin,
  IconPinnedOff,
  IconServer,
  IconTrash,
} from "@tabler/icons-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import type { Bot } from "@/features/bots/api";
import { skillsQuery, botSkillPath, botSkillsQuery, skillPath } from "./api";
import type { ListedSkill, SkillPackage, SharedSkill } from "./api";
import { send } from "@/lib/api";
import { ALL, SHARED, useBotQueries } from "@/features/bots/queries";
import {
  ConfirmDeleteContent,
  FilterPills,
  PageToolbar,
  RowMenu,
  Section,
  SectionEmpty,
  UsedBy,
  Page,
  ErrorAlert,
} from "@/components/page";
import { BotAvatar } from "@/components/bot-avatar";
import { cn } from "@/lib/utils";
import { invalidateSkills } from "./skill-cache";
import { allPill, botPill, sharedPill } from "@/features/bots/bot-pills";

const DEFAULT = "default";

type SkillFilter = { scope: string; needle: string };

type BundledSkill = Extract<ListedSkill, { source: "bundled" }>;

type BotSkill = SkillPackage;

type SkillBot = Omit<Bot, "skills"> & { skills: Array<BotSkill> };

function useRemoveSkills() {
  const shared = useMutation({
    mutationFn: (skill: SharedSkill) =>
      send<"deleteSkill">(skillPath(skill.id), "DELETE"),
    onSettled: invalidateSkills,
  });

  const botSkill = useMutation({
    mutationFn: ({ bot, skill }: { bot: SkillBot; skill: BotSkill }) =>
      send<"deleteAgentSkill">(botSkillPath(bot.id, skill.id), "DELETE"),
    onSettled: invalidateSkills,
  });

  const pin = useMutation({
    mutationFn: ({ bot, skill }: { bot: SkillBot; skill: BotSkill }) =>
      send<"updateAgentSkill">(botSkillPath(bot.id, skill.id), "PATCH", {
        pinned: !skill.pinned,
      }),
    onSettled: invalidateSkills,
  });

  return { shared, botSkill, pin };
}

function SkillPills({
  bots,
  skills,
  scope,
  onScope,
  unavailable,
}: {
  bots: Array<SkillBot>;
  skills: Array<ListedSkill>;
  scope: string;
  onScope: (scope: string) => void;
  unavailable: Set<string>;
}) {
  const shared = skills.filter((skill) => skill.source === "shared").length;
  const bundled = skills.filter((skill) => skill.source === "bundled").length;
  const own = bots.reduce((sum, bot) => sum + bot.skills.length, 0);

  return (
    <FilterPills
      label="Whose skills"
      value={scope}
      onChange={onScope}
      pills={[
        allPill(unavailable.size ? undefined : shared + own + bundled),
        sharedPill(shared),
        ...bots.map((bot) =>
          botPill(bot, unavailable.has(bot.id) ? undefined : bot.skills.length),
        ),
        {
          value: DEFAULT,
          label: "Default",
          icon: <IconServer />,
          count: bundled,
        },
      ]}
    />
  );
}

const matches = (
  skill: { name: string; instructions: string },
  needle: string,
) =>
  !needle ||
  skill.name.toLowerCase().includes(needle) ||
  skill.instructions.toLowerCase().includes(needle);

const glimpse = (instructions: string) =>
  instructions
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean) ?? "No instructions.";

function SkillMenu({
  onDelete,
  items,
}: {
  onDelete: () => void;
  items?: ReactNode;
}) {
  return (
    <RowMenu>
      {items}
      {items && <DropdownMenuSeparator />}
      <DropdownMenuItem variant="destructive" onClick={onDelete}>
        <IconTrash />
        Delete
      </DropdownMenuItem>
    </RowMenu>
  );
}

function SkillRow({
  name,
  line,
  instructions,
  path,
  badge,
  usage,
  menuItems,
  deleteDescription,
  onDelete,
}: {
  name: string;
  line: string;
  instructions: string;
  path?: string | undefined;
  badge?: ReactNode;
  usage?: ReactNode;
  menuItems?: ReactNode;
  deleteDescription?: string | undefined;
  onDelete?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <div className="group/row flex flex-col transition-colors hover:bg-muted/50">
      <div className="flex items-center gap-2.5 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-md text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          onClick={() => setOpen(!open)}
        >
          <span className="shrink-0 text-sm font-medium">{name}</span>
          {badge}
          <span className="truncate text-xs text-muted-foreground">{line}</span>
        </button>
        {usage}
        {onDelete ? (
          <>
            <SkillMenu onDelete={() => setDeleting(true)} items={menuItems} />
            <AlertDialog open={deleting} onOpenChange={setDeleting}>
              <ConfirmDeleteContent
                title={`Delete ${name}?`}
                description={deleteDescription ?? "This cannot be undone."}
                onConfirm={onDelete}
              />
            </AlertDialog>
          </>
        ) : (
          <IconChevronRight
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-2 px-3 pb-2.5">
          <p className="text-sm whitespace-pre-wrap text-muted-foreground">
            {instructions || "No instructions."}
          </p>
          {path && (
            <span className="font-mono text-xs text-muted-foreground">
              {path}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const botSkillsEmpty = (bot: SkillBot, needle: string) => {
  if (bot.skills.some((skill) => matches(skill, needle))) {
    return null;
  }

  return bot.skills.length
    ? "No skills match your search."
    : "No skills of its own yet.";
};

function BotSkillSections({
  bots,
  filter,
  remove,
}: {
  bots: Array<SkillBot>;
  filter: SkillFilter;
  remove: ReturnType<typeof useRemoveSkills>;
}) {
  const { scope, needle } = filter;

  const owners =
    scope === ALL
      ? bots.filter((bot) => bot.skills.some((skill) => matches(skill, needle)))
      : bots.filter((bot) => bot.id === scope);

  if (!owners.length) {
    return null;
  }

  return owners.map((bot) => (
    <Section
      key={bot.id}
      title={bot.name}
      icon={<BotAvatar bot={bot} size={22} />}
      description={`Only ${bot.name} has these. Chat with ${bot.name} to add or update them.`}
    >
      {botSkillsEmpty(bot, needle) && (
        <SectionEmpty>{botSkillsEmpty(bot, needle)}</SectionEmpty>
      )}
      {bot.skills.map((skill) =>
        matches(skill, needle) ? (
          <SkillRow
            key={skill.id}
            name={skill.name}
            line={skill.description || glimpse(skill.instructions)}
            instructions={skill.instructions}
            badge={skill.pinned && <Badge variant="outline">Pinned</Badge>}
            menuItems={
              <DropdownMenuItem
                onClick={() => remove.pin.mutate({ bot, skill })}
              >
                {skill.pinned ? <IconPinnedOff /> : <IconPin />}
                {skill.pinned ? "Unpin" : "Pin"}
              </DropdownMenuItem>
            }
            deleteDescription={`${bot.name} loses this skill. This cannot be undone.`}
            onDelete={() => remove.botSkill.mutate({ bot, skill })}
          />
        ) : null,
      )}
    </Section>
  ));
}

function SharedSkillsSection({
  shared,
  bots,
  remove,
}: {
  shared: Array<SharedSkill>;
  bots: Array<SkillBot>;
  remove: ReturnType<typeof useRemoveSkills>;
}) {
  return (
    <Section
      title="Shared"
      description="Shared skills currently enabled for your bots."
    >
      {shared.length === 0 && (
        <SectionEmpty>No shared skills yet.</SectionEmpty>
      )}
      {shared.map((skill) => {
        const count = bots.filter((bot) =>
          bot.sharedSkills?.includes(skill.id),
        ).length;

        return (
          <SkillRow
            key={skill.id}
            name={skill.name}
            line={skill.description || glimpse(skill.instructions)}
            instructions={skill.instructions}
            usage={
              count ? (
                <UsedBy count={count} className="shrink-0 text-xs" />
              ) : null
            }
            deleteDescription="Every bot that uses it loses it. This cannot be undone."
            onDelete={() => remove.shared.mutate(skill)}
          />
        );
      })}
    </Section>
  );
}

function DefaultSkillsSection({ bundled }: { bundled: Array<BundledSkill> }) {
  return (
    <Section
      title="Default"
      description="Every bot has these. They're files in CRUMBLE_SKILLS_DIR and reload live."
    >
      {bundled.length === 0 && <SectionEmpty>No default skills.</SectionEmpty>}
      {bundled.map((skill) => (
        <SkillRow
          key={skill.id}
          name={skill.name}
          line={skill.description || glimpse(skill.instructions)}
          instructions={skill.instructions}
          path={skill.path}
        />
      ))}
    </Section>
  );
}

function SkillSections({
  bots,
  skills,
  filter,
  remove,
  unavailable,
}: {
  bots: Array<SkillBot>;
  skills: Array<ListedSkill>;
  filter: SkillFilter;
  remove: ReturnType<typeof useRemoveSkills>;
  unavailable: Set<string>;
}) {
  const bundled = skills.flatMap((skill) =>
    skill.source === "bundled" ? [skill] : [],
  );

  const shared = skills.flatMap((skill) =>
    skill.source === "shared" ? [skill] : [],
  );

  const shows = (scope: string) =>
    filter.scope === ALL || filter.scope === scope;

  const ownScope = filter.scope !== SHARED && filter.scope !== DEFAULT;

  return (
    <>
      {shows(SHARED) && (
        <SharedSkillsSection shared={shared} bots={bots} remove={remove} />
      )}
      {ownScope && (
        <BotSkillSections
          bots={bots.filter((bot) => !unavailable.has(bot.id))}
          filter={filter}
          remove={remove}
        />
      )}
      {shows(DEFAULT) && <DefaultSkillsSection bundled={bundled} />}
    </>
  );
}

function SkillsBody({
  bots,
  skillBots,
  botSkillsPending,
  botSkillErrors,
  skills,
  filter,
  remove,
}: {
  bots: UseQueryResult<Array<Bot>>;
  skillBots: Array<SkillBot>;
  botSkillsPending: boolean;
  botSkillErrors: Array<{ bot: Bot; error: Error }>;
  skills: UseQueryResult<Array<ListedSkill>>;
  filter: SkillFilter;
  remove: ReturnType<typeof useRemoveSkills>;
}) {
  if (skills.isPending || bots.isPending || botSkillsPending) {
    return <Skeleton className="h-40" />;
  }

  if (bots.isError) {
    return <ErrorAlert>{bots.error.message}</ErrorAlert>;
  }

  if (skills.isError) {
    return <ErrorAlert>{skills.error.message}</ErrorAlert>;
  }

  return (
    <>
      {botSkillErrors.map(({ bot, error }) => (
        <Alert key={bot.id} variant="destructive">
          <AlertDescription>
            Could not load {bot.name}&apos;s skills: {error.message}
          </AlertDescription>
        </Alert>
      ))}
      <SkillSections
        bots={skillBots}
        skills={(skills.data ?? []).filter((skill) =>
          matches(skill, filter.needle),
        )}
        filter={filter}
        remove={remove}
        unavailable={new Set(botSkillErrors.map(({ bot }) => bot.id))}
      />
    </>
  );
}

function usePersonalSkills() {
  const { bots, entries, refreshing } = useBotQueries(botSkillsQuery);

  const skillBots = entries.map(({ bot, query }) => ({
    ...bot,
    skills: query.data ?? [],
  }));

  const botSkillErrors = entries.flatMap(({ bot, query }) =>
    query.isError ? [{ bot, error: query.error }] : [],
  );

  const botSkillsPending = entries.some(({ query }) => query.isPending);

  return { bots, refreshing, skillBots, botSkillsPending, botSkillErrors };
}

const firstError = (remove: ReturnType<typeof useRemoveSkills>) =>
  remove.shared.error ?? remove.botSkill.error ?? remove.pin.error;

export function SkillsPage() {
  const { bots, refreshing, skillBots, botSkillsPending, botSkillErrors } =
    usePersonalSkills();

  const skills = useQuery(skillsQuery);
  const unavailable = new Set(botSkillErrors.map(({ bot }) => bot.id));
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState(ALL);
  const remove = useRemoveSkills();
  const failure = firstError(remove);
  const needle = search.trim().toLowerCase();

  return (
    <Page
      title="Skills"
      refreshing={refreshing || skills.isFetching}
      onRefresh={() => void invalidateSkills()}
    >
      <div className="flex flex-col gap-3">
        <PageToolbar
          search={search}
          searchLabel="Search skills"
          onSearch={setSearch}
        />
        <SkillPills
          bots={skillBots}
          skills={skills.data ?? []}
          scope={scope}
          onScope={setScope}
          unavailable={unavailable}
        />
      </div>
      {failure && <ErrorAlert>{failure.message}</ErrorAlert>}
      <SkillsBody
        bots={bots}
        skillBots={skillBots}
        botSkillsPending={botSkillsPending}
        botSkillErrors={botSkillErrors}
        skills={skills}
        filter={{ scope, needle }}
        remove={remove}
      />
    </Page>
  );
}
