"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SlcanAdapter } = require("../lib/slcanAdapter");

test("SLCAN feedback errors include the command that failed", async () => {
  const adapter = new SlcanAdapter();
  adapter._writeRaw = async () => {};
  const pending = adapter.sendCommand("MFEDSAB", true);
  adapter._handleLine("#2");
  await assert.rejects(pending, /Command "MFEDSAB" failed: firmware feedback #2: InvalidParameter/);
});

test("SLCAN start timing matches the Elmue G4 recommended values", () => {
  // This is covered by the dedicated bitTiming tests; kept as an integration
  // guard that importing the adapter does not alter the calculator.
  const { calculateBitTiming } = require("../lib/bitTiming");
  const timing = calculateBitTiming(160_000_000, 500_000, 75, {
    brp_min: 1,
    brp_max: 512,
    seg1_min: 1,
    seg1_max: 256,
    seg2_min: 1,
    seg2_max: 128,
    sjw_max: 128,
  });
  assert.deepEqual(
    { brp: timing.brp, seg1: timing.seg1, seg2: timing.seg2, sjw: timing.sjw },
    { brp: 1, seg1: 239, seg2: 80, sjw: 80 }
  );
});

test("SLCAN start does not fail when optional mode flags are rejected", async () => {
  const adapter = new SlcanAdapter();
  adapter.connected = true;
  adapter.info = {
    clockMhz: 160,
    supportsFd: true,
    limits: {
      nominal: { brp_min: 1, brp_max: 512, seg1_min: 1, seg1_max: 256, seg2_min: 1, seg2_max: 128, sjw_max: 128 },
      data: { brp_min: 1, brp_max: 32, seg1_min: 1, seg1_max: 32, seg2_min: 1, seg2_max: 16, sjw_max: 16 },
    },
  };
  adapter._writeRaw = async () => {};
  adapter.sendCommand = async (cmd) => {
    if (["ME", "MS", "MD", "MA", "MB", "MFEDSAB"].includes(cmd)) {
      throw new Error(`Command "${cmd}" failed: firmware feedback #2: InvalidParameter`);
    }
    return "#";
  };

  const timings = await adapter.configureAndStart({
    nominalBitrate: 500000,
    nominalSamplePct: 75,
    enableFd: false,
    mode: "normal",
    autoRetransmit: true,
    autoRecover: true,
    busloadIntervalMs: 500,
  });
  assert.equal(timings.nominalTiming.actualBaud, 500000);
  assert.equal(adapter.streaming, true);
});
