"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { calculateBitTiming } = require("../lib/bitTiming");

const NOMINAL = { brp_min: 1, brp_max: 512, seg1_min: 1, seg1_max: 256, seg2_min: 1, seg2_max: 128, sjw_max: 128 };
const DATA = { brp_min: 1, brp_max: 32, seg1_min: 1, seg1_max: 32, seg2_min: 1, seg2_max: 16, sjw_max: 16 };

test("computes CANable 2.5 STM32G4 nominal timing with SJW = min(Seg1,Seg2)", () => {
  const timing = calculateBitTiming(160_000_000, 500_000, 75, NOMINAL);
  assert.ok(timing);
  assert.equal(timing.brp, 1);
  assert.equal(timing.seg1, 239);
  assert.equal(timing.seg2, 80);
  assert.equal(timing.sjw, 80);
  assert.equal(timing.actualBaud, 500_000);
  assert.ok(Math.abs(timing.actualSamplePct - 75) < 0.2);
});

test("computes CANable 2.5 STM32G4 2 Mbit/s data timing with SJW = min(Seg1,Seg2)", () => {
  const timing = calculateBitTiming(160_000_000, 2_000_000, 75, DATA);
  assert.ok(timing);
  assert.equal(timing.brp, 2);
  assert.equal(timing.seg1, 29);
  assert.equal(timing.seg2, 10);
  assert.equal(timing.sjw, 10);
  assert.equal(timing.actualBaud, 2_000_000);
});

test("respects reported SJW limits", () => {
  const timing = calculateBitTiming(160_000_000, 500_000, 75, { ...NOMINAL, sjw_max: 40 });
  assert.ok(timing);
  assert.equal(timing.sjw, 40);
});
