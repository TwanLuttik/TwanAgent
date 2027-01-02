import { costFigures, costNotes, trackingCover, type CaptainAnalytics } from "../../lib/captain-analytics";
import { formatUsd } from "../../lib/usage";
import { UsageSection } from "../../views/usage/UsageChrome";
import { Stat } from "../../views/usage/UsageOverview";
import { Note } from "./AnalyticsBits";

export function CostSection({ report }: { report: CaptainAnalytics }) {
  const { cost } = report;
  if (!cost) return null;
  return (
    <UsageSection title="Real cost and wake-ups" action={cost.usd != null ? `About ${formatUsd(cost.usd)} at list prices` : null}>
      <div className="-mx-3 grid grid-cols-2 @xl:grid-cols-3 @4xl:grid-cols-5">
        {costFigures(cost).map((figure) => (
          <Stat key={figure.label} {...figure} />
        ))}
      </div>
      <div className="mt-2">
        <Note>{costNotes(cost, trackingCover(report)).join(" ")}</Note>
      </div>
    </UsageSection>
  );
}
