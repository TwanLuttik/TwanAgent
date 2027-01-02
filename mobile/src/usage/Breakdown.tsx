import { memo, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { count } from "../lib/format";
import { costLabel, formatTokens, PROVIDER_COLORS, PROVIDER_NAMES, shareLabel, sortUsage, type UsageMetric } from "../lib/usage";
import { haptic } from "../platform/native";
import type { UsageGroup, UsageProviderGroup, UsageReport } from "../protocol/types";
import { Pill, RowPress, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Fold, Turn } from "../ui/Motion";
import { C, ink } from "../ui/theme";
import { Block, Fill, Mark, Panel, Segments, u } from "./parts";

export type Grouping = "models" | "projects";
const LIMIT = 6;
const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
const serverNote = (n: number) => (n > 0 ? `${formatTokens(n)} on a server` : "");

function Row({ g, name, sub, lead, color, report, metric, nested, right }: { g: UsageGroup; name: string; sub?: string; lead?: ReactNode; color: string; report: UsageReport; metric: UsageMetric; nested?: boolean; right?: ReactNode }) {
  const total = report[metric];
  const main = metric === "usd" ? costLabel(g) : formatTokens(g.tokens);
  const other = metric === "usd" ? formatTokens(g.tokens) : report.usd > 0 ? costLabel(g) : "";
  return (
    <View style={[s.row, nested && s.child]} accessible={!right} accessibilityLabel={`${name}, ${main}, ${shareLabel(g[metric], total)}${other ? `, ${other}` : ""}${sub ? `. ${sub}` : ""}`}>
      {lead ? <View style={{ marginTop: 2 }}>{lead}</View> : null}
      <View style={{ flex: 1, gap: nested ? 4 : 6 }}>
        <View style={u.row}>
          <T style={[u.body, { flex: 1, fontWeight: nested ? "400" : "600" }, nested && { fontSize: 13.5, color: C.soft }]} numberOfLines={1}>{name}</T>
          <T style={[u.body, { fontWeight: nested ? "500" : "600" }, nested && { fontSize: 13.5 }, metric === "usd" && !g.priced && { color: C.muted }]}>{main}</T>
        </View>
        <View style={[s.track, nested && { height: 3 }]}>
          <Fill share={total > 0 ? g[metric] / total : 0} color={color} opacity={nested ? 0.55 : 1} />
        </View>
        <View style={u.row}>
          <T style={[u.tiny, { flex: 1 }]} numberOfLines={1}>{join(shareLabel(g[metric], total), sub ?? "")}</T>
          {other ? <T style={u.tiny}>{metric === "usd" ? `${other} tokens` : other}</T> : null}
        </View>
      </View>
      {right ? <View style={{ alignSelf: "center", width: 12 }}>{right}</View> : null}
    </View>
  );
}

function Provider({ p, report, metric, open, onToggle, gutter }: { p: UsageProviderGroup; report: UsageReport; metric: UsageMetric; open: boolean; onToggle: () => void; gutter: boolean }) {
  const models = sortUsage(p.models, metric);
  const color = PROVIDER_COLORS[p.provider];
  const name = p.name || PROVIDER_NAMES[p.provider];
  const many = models.length > 1;
  const sub = many ? join(count(models.length, "model"), serverNote(p.server_tokens)) : join(models[0]?.name ?? "", serverNote(p.server_tokens));
  const spacer = gutter ? <View /> : undefined;
  if (!many) return <Row g={p} name={name} sub={sub} lead={<Mark provider={p.provider} />} color={color} report={report} metric={metric} right={spacer} />;
  return (
    <View>
      <RowPress onPress={onToggle} state={{ expanded: open }} label={`${name}, ${metric === "usd" ? costLabel(p) : formatTokens(p.tokens)}, ${sub}`} hint={open ? "Hides its models" : "Shows its models"}>
        <Row g={p} name={name} sub={sub} lead={<Mark provider={p.provider} />} color={color} report={report} metric={metric} right={<Turn on={open} size={12} />} />
      </RowPress>
      <Fold open={open}>
        <View style={{ paddingBottom: 6 }}>
          {models.map((m, i) => <Row key={`${m.id}:${i}`} nested g={m} name={m.name || m.id || "Unknown model"} sub={join(serverNote(m.server_tokens), m.priced ? "" : "No list price")} color={color} report={report} metric={metric} right={spacer} />)}
        </View>
      </Fold>
    </View>
  );
}

export const Breakdown = memo(function Breakdown({ report, metric, by, onBy }: { report: UsageReport; metric: UsageMetric; by: Grouping; onBy: (b: Grouping) => void }) {
  const [all, setAll] = useState(false);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const providers = sortUsage(report.providers, metric);
  const projects = sortUsage(report.projects, metric);
  const first = providers.find((p) => p.models.length > 1)?.provider;
  const shown = all ? projects : projects.slice(0, LIMIT);
  const none = by === "models" ? !providers.length : !projects.length;
  return (
    <Block
      title="Breakdown"
      right={<Segments<Grouping> small label="Group by" style={{ width: 164 }} items={[{ id: "models", label: "Models" }, { id: "projects", label: "Projects" }]} value={by} onChange={(b) => { setAll(false); onBy(b); }} />}
    >
      <Panel style={{ padding: 0, overflow: "hidden" }}>
        {none ? <T style={[u.small, { padding: 14 }]}>Nothing to break down.</T> : null}
        {by === "models"
          ? providers.map((p, i) => {
              const open = toggled[p.provider] ?? p.provider === first;
              return (
                <View key={p.id || p.provider} style={i > 0 && s.line}>
                  <Provider p={p} report={report} metric={metric} open={open} gutter={!!first} onToggle={() => { haptic.tap(); setToggled((t) => ({ ...t, [p.provider]: !open })); }} />
                </View>
              );
            })
          : shown.map((g, i) => (
              <View key={`${g.id}:${i}`} style={i > 0 && s.line}>
                <Row g={g} name={g.name || "No project"} sub={serverNote(g.server_tokens)} lead={<Icon name="folder" size={15} color={C.muted} />} color={C.accentSoft} report={report} metric={metric} />
              </View>
            ))}
      </Panel>
      {by === "projects" && projects.length > LIMIT ? (
        <View style={{ alignItems: "center" }}><Pill label={all ? "Show fewer" : `Show all ${projects.length}`} onPress={() => setAll(!all)} /></View>
      ) : null}
    </Block>
  );
});

const s = StyleSheet.create({
  row: { flexDirection: "row", gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  child: { paddingLeft: 39, paddingVertical: 6 },
  track: { height: 4, borderRadius: 99, backgroundColor: ink(0.07), overflow: "hidden" },
  line: { borderTopWidth: 1, borderColor: C.hair },
});
