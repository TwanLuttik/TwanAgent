import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatUptime, growthLabel, hostRangeSeries, hostTone, nearestPoint, seriesSummary, timeChartPath, appendHostSample, applyLiveSample, mergeHostPull, seriesNote, sparkPoints, usedOf, usedShare } from "../host-stats.ts";

describe("host stats", () => {
  it("clamps a meter to the disk that was recorded", () => {
    assert.equal(usedShare(50, 100), 0.5);
    assert.equal(usedShare(150, 100), 1);
    assert.equal(usedShare(10, 0), 0);
  });

  it("writes both sizes when the total is known", () => {
    assert.equal(usedOf(1024, 2048), "1 KB / 2 KB");
    assert.equal(usedOf(512, 0), "512 B");
  });

  it("scales a sparkline to the full range, not the tallest point", () => {
    const low = sparkPoints([10], 100, 16, 100);
    const high = sparkPoints([100], 100, 16, 100);
    assert.notEqual(low, high);
    assert.equal(sparkPoints([], 100, 16, 100), "");
    const line = sparkPoints([0, 100], 100, 16, 100).split(" ");
    assert.equal(line.length, 2);
    assert.ok(Number(line[0].split(",")[1]) > Number(line[1].split(",")[1]));
  });

  it("keeps a short live tail and drops the oldest point", () => {
    const first = appendHostSample([], { at: 1, cpu_pct: 1, mem_used: 0, mem_total: 1, disk_used: 0, disk_total: 1 }, 2);
    const next = appendHostSample(first, { at: 2, cpu_pct: 2, mem_used: 0, mem_total: 1, disk_used: 0, disk_total: 1 }, 2);
    const third = appendHostSample(next, { at: 2, cpu_pct: 9, mem_used: 0, mem_total: 1, disk_used: 0, disk_total: 1 }, 2);
    assert.deepEqual(third.map((row) => row.at), [1, 2]);
    assert.equal(third[1].cpu_pct, 9);
    const capped = appendHostSample(third, { at: 3, cpu_pct: 3, mem_used: 0, mem_total: 1, disk_used: 0, disk_total: 1 }, 2);
    assert.deepEqual(capped.map((row) => row.at), [2, 3]);
  });

  it("calls a short series live and a day of samples 24h", () => {
    assert.equal(seriesNote([{ at: 0 }, { at: 4_000 }]), "live");
    assert.equal(seriesNote([{ at: 0 }, { at: 20 * 60 * 1000 }]), "24h");
    assert.equal(seriesNote([{ at: 5 }]), "");
  });

  it("adds a socket sample without dropping the stored day", () => {
    const sample = { at: 30, cpu_pct: 12, mem_used: 1, mem_total: 2, disk_used: 1, disk_total: 2 };
    const older = { at: 5, cpu_pct: 1, mem_used: 1, mem_total: 2, disk_used: 1, disk_total: 2 };
    const next = applyLiveSample({ latest: older, history: [older] }, sample);
    assert.equal(next.latest?.at, 30);
    assert.deepEqual(next.live, [sample]);
    assert.equal(next.history[0]?.at, 5);
    const kept = applyLiveSample(next, older);
    assert.equal(kept.latest?.at, 30);
    assert.deepEqual(kept.live.map((row) => row.at), [5, 30]);
  });

  it("does not let a stored pull replace a newer live sample", () => {
    const live = { at: 20, cpu_pct: 40, mem_used: 1, mem_total: 2, disk_used: 1, disk_total: 2 };
    const pulled = { at: 10, cpu_pct: 10, mem_used: 1, mem_total: 2, disk_used: 1, disk_total: 2 };
    const merged = mergeHostPull(
      { latest: pulled, history: [pulled] },
      { latest: live, history: [], live: [live] },
    );
    assert.equal(merged?.latest?.at, 20);
    assert.deepEqual(merged?.live, [live]);
    assert.equal(merged?.history[0]?.at, 10);
  });

  it("joins the server's live tail with pushes and keeps details", () => {
    const merged = mergeHostPull(
      { latest: { at: 2 }, history: [], live: [{ at: 1 }, { at: 2 }], details: "old" },
      { latest: { at: 3 }, live: [{ at: 2 }, { at: 3 }], details: "new" },
    );
    assert.deepEqual(merged?.live.map((row) => row.at), [1, 2, 3]);
    assert.equal(merged?.details, "new");
    assert.equal(applyLiveSample(merged, { at: 4 }).details, "new");
  });

  it("cuts each range back from the newest reading", () => {
    const hour = 3_600_000;
    const history = [{ at: 0 }, { at: 5 * hour }, { at: 5.5 * hour }];
    const host = { latest: { at: 5.6 * hour }, history, live: [{ at: 5.6 * hour }] };
    assert.equal(hostRangeSeries(host, "day").length, 4);
    assert.equal(hostRangeSeries(host, "hour").length, 3);
    assert.equal(hostRangeSeries(host, "live").length, 1);
    assert.equal(hostRangeSeries({ ...host, hour: [{ at: 5.5 * hour }] }, "hour").length, 2);
    const later = applyLiveSample(host, { at: 6 * hour });
    assert.equal(later.history.length, 4);
    assert.equal(later.hour.length, 1);
  });

  it("summarizes and labels readings", () => {
    assert.deepEqual(seriesSummary([0.2, 0.6]), { avg: 0.4, peak: 0.6 });
    assert.equal(hostTone(0.5), "ok");
    assert.equal(hostTone(0.85), "warn");
    assert.equal(hostTone(0.95), "err");
    assert.equal(formatUptime(0), "");
    assert.equal(formatUptime(8 * 60_000), "8m");
    assert.equal(formatUptime(192 * 60_000), "3h 12m");
    assert.equal(formatUptime(76 * 3_600_000), "3d 4h");
    assert.equal(growthLabel(0, 1024), "");
    assert.equal(growthLabel(0, 1024 ** 3), "+1 GB");
  });

  it("places chart points by time", () => {
    const points = [{ at: 0, value: 0 }, { at: 25, value: 1 }, { at: 100, value: 0 }];
    assert.equal(timeChartPath(points, 100, 12).line, "M0.00 11.00 L25.00 1.00 L100.00 11.00");
    assert.equal(nearestPoint(points, 0.3), 1);
    assert.equal(timeChartPath([], 100, 12).line, "");
  });
});
