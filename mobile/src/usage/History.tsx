import { memo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { formatDuration, formatTokens, formatUsd, metricFor, mixParts, rangeName, shareLabel, unpriced, type MixPart, type UsageMetric } from "../lib/usage";
import { USAGE_RANGES } from "../protocol/usage";
import type { UsageHistory, UsageRange, UsageReport } from "../protocol/types";
import { Empty, Pill, Rise, Dot, T } from "../ui/controls";
import { C, ink } from "../ui/theme";
import { Breakdown, type Grouping } from "./Breakdown";
import { Block, NUM, Panel, Segments, u } from "./parts";
import { UsageChart } from "./UsageChart";

const RANGES = USAGE_RANGES.map((id) => ({ id, label: id }));
const METRICS: { id: UsageMetric; label: string }[] = [{ id: "usd", label: "Spend" }, { id: "tokens", label: "Tokens" }];
const MIX: Record<MixPart["id"], string> = { input: ink(0.75), cached: ink(0.3), output: C.accentSoft };

function Figure({ label, value, of }: { label: string; value: string; of?: string }) {
  return (
    <View style={{ flex: 1, gap: 2 }} accessible accessibilityLabel={`${label}: ${value}${of ? ` ${of}` : ""}`}>
      <T style={u.tiny} numberOfLines={1}>{label}</T>
      <T style={s.figure} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{value}{of ? <T style={u.small}> {of}</T> : null}</T>
    </View>
  );
}

function Mix({ report }: { report: UsageReport }) {
  const { parts, total } = mixParts(report);
  if (total <= 0) return null;
  return (
    <Block title="Token mix" right={report.mix.saved_usd > 0 ? <T style={[u.small, { color: C.ok }]}>Cache saved {formatUsd(report.mix.saved_usd)}</T> : null}>
      <Panel style={{ gap: 10 }}>
        <View style={s.mix}>
          {parts.filter((p) => p.value > 0).map((p) => <View key={p.id} style={{ flexGrow: p.value / total, flexBasis: 0, minWidth: 3, backgroundColor: MIX[p.id] }} />)}
        </View>
        {parts.map((p) => (
          <View key={p.id} style={u.row} accessible accessibilityLabel={`${p.label}: ${formatTokens(p.value)}, ${shareLabel(p.value, total)}`}>
            <Dot color={MIX[p.id]} size={8} />
            <T style={[u.body, { flex: 1, fontSize: 13.5, color: C.dim }]}>{p.label}</T>
            <T style={[u.body, { fontSize: 13.5 }]}>{formatTokens(p.value)}</T>
            <T style={[u.small, { width: 46, textAlign: "right" }]}>{shareLabel(p.value, total)}</T>
          </View>
        ))}
      </Panel>
    </Block>
  );
}

type Props = { history: UsageHistory; range: UsageRange; metric: UsageMetric; by: Grouping; now: number; scrub?: boolean; peek: ReactNode; onChange: (c: { range?: UsageRange; metric?: UsageMetric; by?: Grouping }) => void };

export const History = memo(function History({ history, range, metric: chosen, by, now, scrub, peek, onChange }: Props) {
  const report = history.reports.find((r) => r.range === range) ?? history.reports[0];
  if (!report) return <View style={{ gap: 24 }}><Empty icon="chart" title="No usage yet" text="Spend and tokens show up here after you send messages." />{peek}</View>;
  const metric = metricFor(report, chosen);
  const free = unpriced(report);
  const active = report.buckets.filter((b) => b.tokens > 0).length;
  const wider = [...history.reports].reverse().find((r) => r.tokens > 0);
  const ranges = history.reports.length === 4 ? RANGES : RANGES.filter((r) => history.reports.some((x) => x.range === r.id));
  const pick = <Segments label="Range" items={ranges} value={report.range} onChange={(r) => onChange({ range: r })} />;

  if (report.tokens <= 0 && report.usd <= 0)
    return (
      <View style={{ gap: 20 }}>
        {pick}
        <Empty key={report.range} icon="chart" title={`No usage in the last ${rangeName(report.range)}`} text="Spend and tokens show up here after you send messages.">
          {wider ? <Pill label={`Show ${rangeName(wider.range)}`} onPress={() => onChange({ range: wider.range })} /> : null}
        </Empty>
        {peek}
      </View>
    );

  const hint = metric === "usd" ? (report.unpriced_tokens > 0 ? `Estimated · ${formatTokens(report.unpriced_tokens)} tokens unpriced` : "Estimated at API list price") : free ? "No list price for these models" : `In the last ${rangeName(report.range)}`;
  return (
    <View style={{ gap: 26 }}>
      <View style={{ gap: 18 }}>
        {pick}
        <View style={[u.row, { alignItems: "flex-end", gap: 12 }]}>
          <View style={{ flex: 1 }} accessible accessibilityLabel={`${metric === "usd" ? formatUsd(report.usd) : `${formatTokens(report.tokens)} tokens`}. ${hint}`}>
            <T style={s.hero} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} maxFontSizeMultiplier={1.2}>{metric === "usd" ? formatUsd(report.usd) : formatTokens(report.tokens)}</T>
            <T style={u.small} numberOfLines={1}>{hint}</T>
          </View>
          <Segments small label="Show" items={METRICS} value={metric} off={free ? "usd" : undefined} onChange={(m) => onChange({ metric: m })} style={{ width: 128, marginBottom: 2 }} />
        </View>
        <UsageChart key={report.range} report={report} metric={metric} now={now} scrub={scrub} />
        <Panel style={s.figures}>
          {metric === "usd" ? <Figure label="Tokens" value={formatTokens(report.tokens)} /> : <Figure label="Est. spend" value={free ? "—" : formatUsd(report.usd)} />}
          <Figure label="Chats" value={String(report.chats)} />
          <Figure label={report.range === "24h" ? "Active hrs" : "Active days"} value={String(active)} of={`/${report.buckets.length}`} />
          <Figure label="Avg turn" value={report.avg_turn_ms === undefined ? "—" : formatDuration(report.avg_turn_ms)} />
        </Panel>
      </View>
      {peek}
      <Rise delay={60}><Mix report={report} /></Rise>
      <Rise delay={100}><Breakdown report={report} metric={metric} by={by} onBy={(b) => onChange({ by: b })} /></Rise>
      <T style={[u.tiny, { textAlign: "center", paddingHorizontal: 12, marginTop: -10 }]}>Includes your computer and servers. Spend is an estimate at API list prices, not what you were billed.</T>
    </View>
  );
});

const s = StyleSheet.create({
  hero: { fontSize: 36, lineHeight: 42, fontWeight: "700", letterSpacing: -1, ...NUM },
  figures: { flexDirection: "row", gap: 10, paddingVertical: 12 },
  figure: { fontSize: 16, lineHeight: 21, fontWeight: "600", ...NUM },
  mix: { flexDirection: "row", gap: 2, height: 8, borderRadius: 99, overflow: "hidden", marginBottom: 2 },
});
