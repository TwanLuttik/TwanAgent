import { useEffect, useState, type ReactNode } from "react";
import { ListSkeleton } from "../../components/Skeleton";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { Symbol } from "../../components/Symbol";
import { Button, OptionSelect, Segmented, type OptionItem } from "../../components/ui";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { CAPTAIN_AVATAR_COLORS, captainAvatarColor, captainAvatarSwatch, captainBubbleFill, newCaptainSeed, type CaptainAvatarType } from "../../lib/captain-avatar";
import { DEFAULT_FOLLOWUPS, DEFAULT_MEMBERS, MOST_MEMBERS, savingsPreset, withRoleModel, type RoleModel, type RoleModelKey, type CaptainRules, type CaptainSettings, type RuleKey, type RuleValue } from "../../lib/captain-settings";
import { captainAvailable } from "../../lib/captain-store";
import { cn } from "../../lib/cn";
import { Block, Empty, Group, Page, Row, Toggle, flatAreaClass, flatFieldClass } from "../settings/SettingsChrome";

type Update = (patch: Partial<CaptainSettings>) => void;

export type CaptainLook = { avatar: CaptainAvatarType; color: string; seed: number };

function bubbleColor(color: string): string {
  return `rgb(${captainBubbleFill(captainAvatarColor(color)).join(" ")})`;
}

/** The captain's glistening sphere and its color. Used when creating one and in its settings. */
export function AvatarPicker({ look, onChange, chat = false }: { look: CaptainLook; onChange: (look: CaptainLook) => void; chat?: boolean }) {
  return (
    <div className="grid gap-3 rounded-[12px] bg-ink/[0.04] p-3">
      <div className="flex items-center gap-4">
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={() => onChange({ ...look, seed: newCaptainSeed() })}
          className="flex shrink-0 cursor-pointer rounded-[10px] p-1 transition-transform duration-150 active:scale-95 motion-reduce:transition-none"
        >
          <CaptainAvatar color={look.color} seed={look.seed} className="size-16 [image-rendering:pixelated]" />
        </button>
        <div className="grid min-w-0 flex-1 justify-items-start gap-3">
          <div className="flex flex-wrap gap-2 p-1" role="listbox" aria-label="Avatar color">
            {CAPTAIN_AVATAR_COLORS.map((swatch) => {
              const selected = swatch.id === look.color;
              return (
                <button
                  key={swatch.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label={swatch.name}
                  title={swatch.name}
                  onClick={() => onChange({ ...look, color: swatch.id })}
                  className={cn(
                    "size-5 cursor-pointer rounded-full ring-offset-2 ring-offset-canvas outline-none focus-visible:ring-2 focus-visible:ring-accent",
                    selected ? "ring-2 ring-ink" : "hover:ring-2 hover:ring-ink/25",
                  )}
                  style={{ background: captainAvatarSwatch(swatch) }}
                />
              );
            })}
          </div>
          <Button variant="toolbar" size="sm" onClick={() => onChange({ ...look, seed: newCaptainSeed() })}>
            <Symbol name="arrow.clockwise" className="size-3.5" />
            Shuffle
          </Button>
        </div>
      </div>
      {chat ? <Preview look={look} /> : null}
    </div>
  );
}

/** How a conversation with this captain is tinted. */
function Preview({ look }: { look: CaptainLook }) {
  return (
    <div aria-hidden className="flex items-end gap-2.5 border-t border-ink/[0.06] px-1 pt-3 pb-1">
      <span className="rounded-[16px] bg-ink/10 px-3.5 py-2 text-[13px] text-ink">On it.</span>
      <span className="ml-auto rounded-[16px] px-3.5 py-2 text-[13px] text-white" style={{ background: bubbleColor(look.color) }}>
        Can you take this?
      </span>
    </div>
  );
}

export function ProfilePage({
  name,
  project,
  movedFrom,
  pinned = "",
  projects,
  look,
  onName,
  onProject,
  onLook,
  onSubmit,
  model,
}: {
  /** The model section, shown under the identity. */
  model?: ReactNode;
  name: string;
  project: string;
  movedFrom: boolean;
  /** Why this captain can't change projects. */
  pinned?: string;
  projects: OptionItem[];
  look: CaptainLook;
  onSubmit: () => void;
  onName: (name: string) => void;
  onProject: (path: string) => void;
  onLook: (look: CaptainLook) => void;
}) {
  const projectHint = pinned
    ? pinned
    : !project
    ? "Pick a project for this captain."
    : movedFrom
      ? "Moves to this project when you save."
      : "Where this captain and its team work.";
  return (
    <Page title="Profile" text="Who this captain is and where it works.">
      <Group title="Identity">
        <Row title="Name">
          <div className="w-60 max-w-full">
            <input aria-label="Name" className={cn(flatFieldClass, "w-full placeholder:text-muted")} value={name} maxLength={48} placeholder="Ada" onChange={(event) => onName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && onSubmit()} />
          </div>
        </Row>
        <Row title="Project" text={projectHint}>
          <div className="w-60 max-w-full">
            <OptionSelect flat label="Project" value={project} placeholder="Choose a project" disabled={Boolean(pinned)} onValueChange={onProject} options={projects} />
          </div>
        </Row>
      </Group>
      {model}
      <Group title="Appearance" text="The color also tints your messages to this captain.">
        <Block className="grid gap-3">
          <AvatarPicker chat look={look} onChange={onLook} />
        </Block>
      </Group>
    </Page>
  );
}

export function JobInput({ value, rows = 4, onChange }: { value: string; rows?: number; onChange: (job: string) => void }) {
  return (
    <textarea
      aria-label="Job"
      rows={rows}
      maxLength={6000}
      value={value}
      className={flatAreaClass}
      placeholder="What is this captain responsible for?"
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** This captain's model, and the one new captains start with. */
export function ModelGroup({
  model,
  options,
  onModel,
  shared,
  sharedOptions,
  lastUsed,
  onShared,
}: {
  model: string;
  options: OptionItem[];
  onModel: (model: string) => void;
  shared: string;
  sharedOptions: OptionItem[];
  /** Name of the model used when no shared default is set. */
  lastUsed: string;
  onShared: (model: string) => void;
}) {
  return (
    <Group title="Model">
      <Row title="This captain" text="Used for your messages, routines, follow-ups, and its team unless you choose otherwise. The composer changes the same model.">
        <div className="w-60 max-w-full">
          <OptionSelect flat label="Model for this captain" value={model} placeholder="Loading" disabled={!model} options={options} onValueChange={onModel} />
        </div>
      </Row>
      <Row title="Default for new captains" text={shared ? "Every new captain starts with this model." : `Every new captain starts with the model you last picked in a chat${lastUsed ? `, now ${lastUsed}` : ""}.`}>
        <div className="w-60 max-w-full">
          <OptionSelect flat label="Default model for new captains" value={shared} options={[{ value: "", label: "Last used model" }, ...sharedOptions]} onValueChange={onShared} />
        </div>
      </Row>
    </Group>
  );
}

export function BehaviorPage({ settings, onChange }: { settings: CaptainSettings; onChange: Update }) {
  const followups = settings.max_followups == null ? "auto" : String(settings.max_followups);
  return (
    <Page title="Behavior" text="What this captain is responsible for and how it works.">
      <Group title="Job" text="Standing instructions it follows in every conversation.">
        <Block>
          <JobInput rows={7} value={settings.job} onChange={(job) => onChange({ job })} />
        </Block>
      </Group>
      <Group title="Work">
        <Row title="Automatic follow-ups" text={`How often it continues by itself after a member finishes. Auto allows ${DEFAULT_FOLLOWUPS}, plus one for each plan step it finishes.`}>
          <div className="w-24">
            <OptionSelect
              flat
              label="Automatic follow-ups"
              value={followups}
              options={[
                { value: "auto", label: "Auto" },
                ...[...new Set([0, 1, 2, 4, 6, 8, 12, settings.max_followups ?? 0])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: n ? String(n) : "Off" })),
              ]}
              onValueChange={(n) => onChange({ max_followups: n === "auto" ? null : Number(n) })}
            />
          </div>
        </Row>
      </Group>
      <Group title="Updates">
        <Toggle checked={!settings.muted} title="Notifications" text="Show a notice when this captain has news." onChange={(on) => onChange({ muted: !on })} />
      </Group>
    </Page>
  );
}

const ROLE_ROWS: { key: RoleModelKey; title: string; text: string }[] = [
  { key: "scout", title: "Scouts", text: "Look things up and report." },
  { key: "builder", title: "Builders", text: "Change files and run commands." },
  { key: "tester", title: "Testers", text: "Run tests and report failures." },
  { key: "reviewer", title: "Reviewers", text: "Read changes for bugs." },
  { key: "small", title: "Small tasks", text: "Work the captain marks as small and simple, in any role." },
];

export type TeamModels = {
  /** The captain's own model. */
  base: string;
  options: (keep: string) => OptionItem[];
  efforts: (model: string) => OptionItem[];
  /** A pick with an effort and context size that model offers. */
  choose: (model: string, effort: string) => RoleModel;
  /** The captain's own effort. */
  effort: string;
  /** Whether the machine running this captain has the savings settings. */
  savings: boolean;
};

const KEEP_EFFORT = "keep";

/** `keep` is set on the row whose unset effort means one step lower. */
function RoleRow({ title, text, inherit, value, models, keep, onChange }: { title: string; text: string; inherit: string; value: RoleModel | undefined; models: TeamModels; keep?: boolean; onChange: (next: RoleModel | null, keep?: boolean) => void }) {
  const model = value?.model ?? "";
  const effort = value?.effort ?? "";
  const efforts = models.efforts(model || models.base);
  const shown = effort && !efforts.some((row) => row.value === effort) ? [...efforts, { value: effort, label: effort }] : efforts;
  const inherited: OptionItem[] = keep === undefined ? [{ value: "", label: "Same effort" }] : [{ value: "", label: "One step lower" }, { value: KEEP_EFFORT, label: "Same effort" }];
  return (
    <Row title={title} text={text}>
      <div className="w-44 max-w-full">
        <OptionSelect
          flat
          label={`Model for ${title.toLowerCase()}`}
          value={model}
          options={[{ value: "", label: inherit }, ...models.options(model)]}
          onValueChange={(next) => onChange(next ? models.choose(next, effort) : null)}
        />
      </div>
      <div className={cn("max-w-full", keep === undefined ? "w-32" : "w-40")}>
        <OptionSelect
          flat
          label={`Effort for ${title.toLowerCase()}`}
          value={keep && !model && !effort ? KEEP_EFFORT : effort}
          placeholder="No effort"
          disabled={!shown.length}
          options={model ? shown : [...inherited, ...shown]}
          onValueChange={(next) => onChange({ model, effort: next === KEEP_EFFORT ? "" : next, context_window: value?.context_window ?? null }, next === KEEP_EFFORT)}
        />
      </div>
    </Row>
  );
}

export function TeamPage({ settings, models, onChange }: { settings: CaptainSettings; models: TeamModels; onChange: Update }) {
  const roles = settings.role_models ?? {};
  const set = (key: RoleModelKey) => (next: RoleModel | null) => onChange({ role_models: withRoleModel(roles, key, next) });
  const members = settings.max_members ?? DEFAULT_MEMBERS;
  const preset = savingsPreset(settings, models.base, models.effort, models.efforts(models.base).map((row) => row.value));
  const applied = !Object.keys(preset).length;
  const setSmall = (next: RoleModel | null, keep?: boolean) =>
    onChange({ role_models: withRoleModel(roles, "small", next), ...(keep === undefined ? {} : { keep_small_effort: keep }) });
  return (
    <Page title="Team" text="How many members work at once, and which models they use.">
      {models.savings ? (
        <Group title="Savings">
          <Row title="Save tokens" text="Runs scouts and testers one effort step lower, small tasks on low effort, and summarizes long member work early. Choices you already made stay.">
            <Button variant="toolbar" disabled={applied} onClick={() => onChange(preset)}>
              {applied ? "Applied" : "Apply preset"}
            </Button>
          </Row>
          <Toggle checked={Boolean(settings.member_fold)} title="Summarize long member work" text="Members fold older context into a summary around 120k tokens. Cheaper on long tasks, but they may reread files." onChange={(on) => onChange({ member_fold: on })} />
        </Group>
      ) : null}
      <Group title="Size">
        <Row title="Members at once" text="More members finish sooner but spend tokens faster. Extra members wait in line.">
          <div className="w-32">
            <OptionSelect
              flat
              label="Members at once"
              value={String(members)}
              options={Array.from({ length: MOST_MEMBERS }, (_, i) => ({ value: String(i + 1), label: i + 1 === DEFAULT_MEMBERS ? `${i + 1} (default)` : String(i + 1) }))}
              onValueChange={(n) => onChange({ max_members: Number(n) === DEFAULT_MEMBERS ? null : Number(n) })}
            />
          </div>
        </Row>
      </Group>
      <Group title="Models by role" text="If a chosen model isn't available, the member uses the captain's model.">
        {ROLE_ROWS.map((row) => (
          <RoleRow key={row.key} title={row.title} text={row.text} inherit={row.key === "small" ? "Same as role" : "Same as captain"} value={roles[row.key]} models={models} {...(row.key === "small" && models.savings ? { keep: Boolean(settings.keep_small_effort), onChange: setSmall } : { onChange: set(row.key) })} />
        ))}
      </Group>
      <Group title="Automatic follow-ups" text="By default these use the captain's model. A different model can't reuse the captain's prompt cache, so each switch rereads the whole conversation and can cost more than it saves.">
        <RoleRow title="Follow-ups" text="Turns that start by themselves when a member finishes." inherit="Same as captain" value={roles.wake} models={models} onChange={set("wake")} />
      </Group>
    </Page>
  );
}

function Choices({
  title,
  text,
  empty,
  options,
  value,
  onChange,
}: {
  title: string;
  text: string;
  empty: string;
  options: string[] | null;
  value: string[] | null;
  onChange: (next: string[] | null) => void;
}) {
  const [query, setQuery] = useState("");
  const known = options ?? [];
  const all = [...new Set([...known, ...(value ?? [])])];
  const needle = query.trim().toLowerCase();
  const shown = needle ? all.filter((name) => name.toLowerCase().includes(needle)) : all;
  const picked = (value ?? []).filter((name) => all.includes(name)).length;
  return (
    <Group
      title={title}
      text={value === null ? text : `${picked} of ${all.length} selected.`}
      action={
        <Segmented
          look="flat"
          label={title}
          value={value === null ? "all" : "some"}
          options={[
            { id: "all", label: "All" },
            { id: "some", label: "Choose" },
          ]}
          onChange={(mode) => {
            if (mode === "all") onChange(null);
            // Choosing before the list arrives would save an empty selection.
            else if (value === null && options) onChange(known);
          }}
        />
      }
    >
      {value === null ? null : options === null && !all.length ? (
        <ListSkeleton label="Loading" rows={3} className="p-3" />
      ) : all.length ? (
        <Block className="grid gap-2.5">
          <div className="flex flex-wrap items-center gap-1">
            {all.length > 8 ? (
              <input type="search" aria-label={`Search ${title.toLowerCase()}`} placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)} className={cn(flatFieldClass, "w-48 placeholder:text-muted")} />
            ) : null}
            <span className="flex-1" />
            <Button variant="toolbar" onClick={() => onChange([...new Set([...value, ...shown])])}>
              Select all
            </Button>
            <Button variant="toolbar" onClick={() => onChange(value.filter((name) => !shown.includes(name)))}>
              Clear
            </Button>
          </div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-1.5">
            {shown.map((name) => {
              const on = value.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  title={name}
                  onClick={() => onChange(on ? value.filter((item) => item !== name) : [...value, name])}
                  className={cn(
                    "flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-[8px] px-2.5 text-left text-[12px]",
                    controlTransition,
                    focusRing,
                    on ? "bg-accent/12 text-ink hover:bg-accent/18" : "bg-ink/[0.04] text-muted hover:bg-ink/[0.08] hover:text-ink",
                  )}
                >
                  <span className={cn("flex size-4 shrink-0 items-center justify-center rounded-[5px]", on ? "bg-accent text-on-accent" : "ring-1 ring-ink/25 ring-inset")}>
                    {on ? <Symbol name="checkmark" className="size-3" /> : null}
                  </span>
                  <span className="truncate">{name}</span>
                </button>
              );
            })}
          </div>
          {shown.length ? null : <p className="m-0 text-[12px] text-muted">Nothing matches that search.</p>}
        </Block>
      ) : (
        <Empty>{empty}</Empty>
      )}
    </Group>
  );
}

export function ToolsPage({ home, settings, onChange }: { home: string; settings: CaptainSettings; onChange: Update }) {
  const [available, setAvailable] = useState<{ skills: string[]; connectors: string[] } | null>(null);
  useEffect(() => {
    let gone = false;
    captainAvailable(home)
      .then((next) => !gone && setAvailable({ skills: next.skills ?? [], connectors: next.connectors ?? [] }))
      .catch(() => !gone && setAvailable({ skills: [], connectors: [] }));
    return () => {
      gone = true;
    };
  }, [home]);
  return (
    <Page title="Tools" text="The skills and connectors this captain can use.">
      <Choices
        title="Skills"
        text="Every skill this project has enabled."
        empty="This project has no skills enabled."
        options={available?.skills ?? null}
        value={settings.skills}
        onChange={(skills) => onChange({ skills })}
      />
      <Choices
        title="Connectors"
        text="Every MCP server this project has enabled."
        empty="This project has no MCP servers enabled."
        options={available?.connectors ?? null}
        value={settings.connectors}
        onChange={(connectors) => onChange({ connectors })}
      />
    </Page>
  );
}

type Rule = { key: RuleKey; label: string; text: string };

const RULE_GROUPS: { title: string; rules: Rule[] }[] = [
  {
    title: "Code and commands",
    rules: [
      { key: "shell", label: "Shell commands", text: "Running commands in the terminal." },
      { key: "edits", label: "File edits", text: "Builders changing files." },
      { key: "commit", label: "Commits", text: "Builders committing their work." },
    ],
  },
  {
    title: "Autonomy",
    rules: [
      { key: "mcp", label: "MCP tools", text: "Calling tools from connectors." },
      { key: "routines", label: "Creating routines", text: "Scheduling work on its own." },
      { key: "handoff", label: "Handoffs", text: "Giving work to other captains." },
    ],
  },
];

type RuleChoice = "default" | Exclude<RuleValue, "">;
const RULE_CHOICES: { id: RuleChoice; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "allow", label: "Allow" },
  { id: "ask", label: "Ask me" },
  { id: "deny", label: "Block" },
];

export type RuleLists = { allow: string; ask: string };

export function RulesPage({ rules, lists, onChange, onLists }: { rules: CaptainRules; lists: RuleLists; onChange: (rules: CaptainRules) => void; onLists: (lists: RuleLists) => void }) {
  return (
    <Page
      title="Approvals"
      text="For this captain and its team, including background work. Default follows the chat's permissions. Read-only mode still blocks changes and shell."
    >
      {RULE_GROUPS.map((group) => (
        <Group key={group.title} title={group.title}>
          {group.rules.map((rule) => (
            <Row key={rule.key} title={rule.label} text={rule.text}>
              <div className="max-w-[calc(100vw-10rem)] overflow-x-auto rounded-[10px] bg-ink/[0.04] p-0.5">
                <Segmented
                  look="flat"
                  label={rule.label}
                  value={rules[rule.key] || "default"}
                  options={RULE_CHOICES}
                  onChange={(value) => onChange({ ...rules, [rule.key]: value === "default" ? "" : value })}
                />
              </div>
            </Row>
          ))}
        </Group>
      ))}
      <Group title="Command exceptions" text="One command per line.">
        <Block className="grid gap-4 sm:grid-cols-2">
          <label className="grid content-start gap-1.5">
            <span className="text-[13px] text-ink">Always allow</span>
            <textarea rows={4} spellCheck={false} className={cn(flatAreaClass, "font-mono")} value={lists.allow} placeholder="cargo test" onChange={(event) => onLists({ ...lists, allow: event.target.value })} />
            <span className="text-[12px] leading-[1.4] text-muted">Commands that start with this. Never chained or redirected ones.</span>
          </label>
          <label className="grid content-start gap-1.5">
            <span className="text-[13px] text-ink">Always ask</span>
            <textarea rows={4} spellCheck={false} className={cn(flatAreaClass, "font-mono")} value={lists.ask} placeholder="git push" onChange={(event) => onLists({ ...lists, ask: event.target.value })} />
            <span className="text-[12px] leading-[1.4] text-muted">Commands that contain this.</span>
          </label>
        </Block>
      </Group>
    </Page>
  );
}

