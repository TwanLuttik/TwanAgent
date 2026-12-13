import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatCardDuration,
  formatGb,
  formatMachineSpec,
  formatUsage,
  historyFromSamples,
  keepLiveNumbers,
  machineCardStatus,
  pushHostHistory,
  sparklinePath,
  withHostSample,
} from "../machine-card.ts";

describe("machine card", () => {
  it("formats sizes the way the card reads", () => {
    assert.equal(formatGb(16 * 1024 ** 3), "16");
    assert.equal(formatGb(5.3 * 1024 ** 3), "5.3");
    assert.equal(formatUsage(5.3 * 1024 ** 3, 16 * 1024 ** 3), "5.3 of 16 GB");
    assert.equal(formatUsage(0, 16 * 1024 ** 3), "0 of 16 GB");
    assert.equal(formatUsage(null, 16 * 1024 ** 3), "16 GB");
    assert.equal(formatMachineSpec(4, 16 * 1024 ** 3, 64 * 1024 ** 3), "4 vCPU · 16 GB · 64 GB disk");
    assert.equal(formatMachineSpec(0, 0, 0), "");
  });

  it("formats boot durations", () => {
    assert.equal(formatCardDuration(11_000), "11s");
    assert.equal(formatCardDuration(102_000), "1m 42s");
    assert.equal(formatCardDuration(400), "0s");
  });

  it("shows a server that is already up before the sample returns", () => {
    assert.deepEqual(machineCardStatus({ card: null, knownOnline: true, pending: true }), {
      label: "Awake",
      awake: true,
    });
    assert.deepEqual(
      machineCardStatus({
        card: { awake: false, measured: false },
        knownOnline: true,
        pending: false,
      }),
      { label: "Awake", awake: true },
    );
    assert.deepEqual(
      machineCardStatus({
        card: { awake: false, measured: true },
        knownOnline: true,
        pending: false,
      }),
      { label: "Stopped", awake: false },
    );
    assert.deepEqual(machineCardStatus({ card: null, knownOnline: null, pending: true }), {
      label: "Checking",
      awake: false,
    });
  });

  it("keeps the socket sample when the ssh card arrives later", () => {
    const sample = { cpu_pct: 40, mem_used: 1, mem_total: 8, disk_used: 3, disk_total: 9 };
    const live = withHostSample(null, sample, "box");
    const ssh = {
      ...live,
      cpu_percent: 1,
      memory_used: 2,
      disk_used: 4,
      cpus: 8,
      initialize_ms: 5000,
      awake: true,
    };
    const merged = keepLiveNumbers(live, ssh);
    assert.equal(merged.cpu_percent, 40);
    assert.equal(merged.memory_used, 1);
    assert.equal(merged.cpus, 8);
    assert.equal(merged.initialize_ms, 5000);
    const history = pushHostHistory(historyFromSamples([sample]), sample);
    assert.equal(history.cpu.length, 2);
    assert.equal(history.cpu[1], 0.4);
  });

  it("draws a line across the samples", () => {
    const path = sparklinePath([0, 1], 100, 40);
    assert.match(path.line, /^M/);
    assert.match(path.area, /Z$/);
    assert.equal(sparklinePath([], 100, 40).line.split("L").length, 2);
  });
});
