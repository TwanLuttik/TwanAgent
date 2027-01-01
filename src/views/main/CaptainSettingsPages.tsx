import { useEffect, useState } from "react";
import { ListSkeleton } from "../../components/Skeleton";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { Symbol } from "../../components/Symbol";
import { Button, OptionSelect, Segmented, type OptionItem } from "../../components/ui";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { CAPTAIN_AVATAR_COLORS, CAPTAIN_AVATAR_TYPES, captainAvatarColor, captainAvatarSwatch, captainBubbleFill, type CaptainAvatarType } from "../../lib/captain-avatar";
import { DEFAULT_FOLLOWUPS, type CaptainRules, type CaptainSettings, type RuleKey, type RuleValue } from "../../lib/captain-settings";
import { captainAvailable } from "../../lib/captain-store";
import { cn } from "../../lib/cn";
import { Block, Empty, Group, Page, Row, Toggle, flatAreaClass, flatFieldClass } from "../settings/SettingsChrome";

type Update = (patch: Partial<CaptainSettings>) => void;

const TYPE_LABEL: Record<CaptainAvatarType, string> = {
  wave: "Wave",
  rings: "Rings",
  crest: "Crest",
  spark: "Spark",
};

export type CaptainLook = { avatar: CaptainAvatarType; color: string; seed: number };

function bubbleColor(color: string): string {
  return `rgb(${captainBubbleFill(captainAvatarColor(color)).join(" ")})`;
}

/** Shape and color of a captain. Used when creating one and in its settings. */
export function AvatarPicker({ look, onChange }: { look: CaptainLook; onChange: (look: CaptainLook) => void }) {
  const redraw = () => onChange({ ...look, seed: look.seed + 1 + (Date.now() % 97) });
  return (
    <div className="grid gap-3">
      <div role="group" aria-label="Avatar shape" className="grid grid-cols-4 gap-2">
        {CAPTAIN_AVATAR_TYPES.map((type) => {
          const selected = type === look.avatar;
          return (
            <button
              key={type}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange({ ...look, avatar: type })}
              className={cn(
                "flex cursor-pointer flex-col items-center gap-2 rounded-[12px] py-3 text-[12px]",
                controlTransition,
                focusRing,
                selected ? "bg-wash-strong text-ink ring-1 ring-ink/25 ring-inset" : "bg-ink/[0.04] text-muted hover:bg-ink/[0.07] hover:text-ink",
              )}
            >
              <CaptainAvatar still type={type} color={look.color} seed={look.seed} className="size-9 rounded-full [image-rendering:pixelated]" />
              {TYPE_LABEL[type]}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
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
        <Button variant="toolbar" size="sm" onClick={redraw}>
          <Symbol name="arrow.clockwise" className="size-3.5" />
          Shuffle
        </Button>
      </div>
    </div>
  );
}

/** The captain as it looks in conversation. */
function Preview({ look }: { look: CaptainLook }) {
  return (
    <div aria-hidden className="flex items-end gap-2.5 rounded-[12px] bg-ink/[0.04] p-4">
      <CaptainAvatar type={look.avatar} color={look.color} seed={look.seed} className="size-9 shrink-0 rounded-full [image-rendering:pixelated]" />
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
  projects,
  look,
  onName,
  onProject,
  onLook,
  onSubmit,
}: {
  name: string;
  project: string;
  movedFrom: boolean;
  projects: OptionItem[];
  look: CaptainLook;
  onSubmit: () => void;
  onName: (name: string) => void;
  onProject: (path: string) => void;
  onLook: (look: CaptainLook) => void;
}) {
  const projectHint = !project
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
            <OptionSelect flat label="Project" value={project} placeholder="Choose a project" onValueChange={onProject} options={projects} />
          </div>
        </Row>
      </Group>
      <Group title="Appearance" text="The color also tints your messages to this captain.">
        <Block className="grid gap-3">
          <Preview look={look} />
          <AvatarPicker look={look} onChange={onLook} />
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

export function BehaviorPage({ settings, models, onChange }: { settings: CaptainSettings; models: { id?: string; name?: string }[]; onChange: Update }) {
  const choices = models.filter((row) => row.id).map((row) => ({ value: row.id!, label: row.name?.trim() || row.id! }));
  if (settings.model && !choices.some((row) => row.value === settings.model)) choices.push({ value: settings.model, label: settings.model });
  const followups = String(settings.max_followups ?? DEFAULT_FOLLOWUPS);
  return (
    <Page title="Behavior" text="What this captain is responsible for and how it works.">
      <Group title="Job" text="Standing instructions it follows in every conversation.">
        <Block>
          <JobInput rows={7} value={settings.job} onChange={(job) => onChange({ job })} />
        </Block>
      </Group>
      <Group title="Work">
        <Row title="Model" text="Leave on the chat's model to switch from the composer.">
          <div className="w-52">
            <OptionSelect flat label="Model" value={settings.model} options={[{ value: "", label: "Same as the chat" }, ...choices]} onValueChange={(model) => onChange({ model })} />
          </div>
        </Row>
        <Row title="Automatic follow-ups" text="How often it continues by itself after a member finishes.">
          <div className="w-24">
            <OptionSelect
              flat
              label="Automatic follow-ups"
              value={followups}
              options={[...new Set([0, 1, 2, 4, 6, 8, 12, Number(followups)])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: n ? String(n) : "Off" }))}
              onValueChange={(n) => onChange({ max_followups: Number(n) })}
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

