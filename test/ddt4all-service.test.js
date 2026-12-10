"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { VirtualAdapter } = require("../lib/virtualAdapter");
const { VirtualDiagnosticEcu } = require("../lib/obd/virtualEcu");
const { ObdInterface } = require("../lib/obd/obdInterface");
const { Ddt4allService, Ddt4allError, expectsResponse } = require("../lib/ddt4all/service");

const ZIP = path.join(__dirname, "..", "ecu_def", "ecu.zip");
const HREF = "RadioNewMM_v0.98_20230718T183725.json";
const VIN = "VF1TESTVIN1234567";

async function makeHarness(options = {}) {
  const adapter = new VirtualAdapter();
  await adapter.connect();
  adapter.streaming = true;
  adapter.mode = "internal_loopback";
  adapter.enableFd = Boolean(options.fdf);
  const ecu = new VirtualDiagnosticEcu(adapter, {
    txId: options.txId ?? 0x732,
    rxId: options.rxId ?? 0x712,
    fdf: Boolean(options.fdf),
    vin: options.vin ?? VIN,
  });
  const obd = new ObdInterface(adapter, { fdf: Boolean(options.fdf), txDl: options.fdf ? 64 : 8 });
  const service = new Ddt4allService({
    getAdapter: () => adapter,
    getObd: () => obd,
    zipPath: ZIP,
    keepaliveIntervalMs: 500,
  });
  return {
    adapter,
    ecu,
    obd,
    service,
    async close() {
      service.close();
      obd.destroy();
      ecu.destroy();
      await adapter.disconnect();
    },
  };
}

test("read decodes a real DDT4all request over Classic CAN ISO-TP", async () => {
  const h = await makeHarness();
  try {
    const res = await h.service.read({ href: HREF, requests: ["DataRead.VIN"], protocol: "can" });
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 1);
    const result = res.results[0];
    assert.equal(result.ok, true);
    assert.equal(result.sentHex, "22F190");
    assert.equal(result.pduHex, `62F190${Buffer.from(VIN).toString("hex").toUpperCase()}`);
    assert.equal(result.values.VIN.display, Buffer.from(VIN).toString("hex").toLowerCase());
  } finally {
    await h.close();
  }
});

test("read supports CAN-FD ISO-TP requests", async () => {
  const h = await makeHarness({ fdf: true });
  try {
    const res = await h.service.read({ href: HREF, requests: ["DataRead.VIN"], protocol: "canfd" });
    assert.equal(res.ok, true);
    assert.equal(res.protocol, "canfd");
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].values.VIN.display, Buffer.from(VIN).toString("hex").toLowerCase());
  } finally {
    await h.close();
  }
});

test("execute builds the request PDU from values and decodes the reply", async () => {
  const h = await makeHarness();
  try {
    const res = await h.service.execute({
      href: HREF,
      protocol: "can",
      requests: [{ name: "DataRead.VIN" }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.results[0].sentHex, "22F190");
    assert.equal(res.results[0].values.VIN.rawHex, Buffer.from(VIN).toString("hex").toLowerCase());
  } finally {
    await h.close();
  }
});

test("startSession sends the DDT4all session command and keeps the ECU awake", async () => {
  const h = await makeHarness();
  try {
    const started = await h.service.startSession({ href: HREF, protocol: "can" });
    assert.equal(started.ok, true);
    assert.ok(started.session);
    assert.ok(started.session.sessionCommandHex);
    assert.equal(started.session.txIdHex, "0x712");
    assert.equal(started.session.rxIdHex, "0x732");

    await new Promise((resolve) => setTimeout(resolve, 1300));
    const status = h.service.status();
    assert.ok(status.session.lastKeepaliveAt, "tester-present keepalive should have fired");
    assert.equal(status.session.lastKeepaliveError, null);

    const stopped = await h.service.stopSession();
    assert.equal(stopped.ok, true);
    assert.equal(h.service.status().session, null);
  } finally {
    await h.close();
  }
});

test("reads from a 29-bit CAN ECU address", async () => {
  const h = await makeHarness({ txId: 0x18daf12d, rxId: 0x18da2df1, fdf: true });
  const href = "N_PZ1A_ABS_VDC_FD_PT_20210513_20210514T052422.json";
  try {
    const res = await h.service.read({ href, requests: ["DataRead.VIN"], protocol: "canfd" });
    assert.equal(res.ok, true);
    assert.equal(res.ext, true);
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].values.VIN.display, Buffer.from(VIN).toString("hex").toLowerCase());
  } finally {
    await h.close();
  }
});

test("returns a negative response error with NRC details", async () => {
  const h = await makeHarness({ txId: 0x760, rxId: 0x740 });
  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  try {
    const res = await h.service.read({ href, requests: ["DataRead.Vehicle speed"], protocol: "can" });
    // The virtual ECU answers 7F 22 31 (requestOutOfRange) for any DID other
    // than the small identification table it implements.
    assert.equal(res.ok, false);
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].nrc, 0x31);
    assert.equal(res.results[0].nrcName, "requestOutOfRange");
  } finally {
    await h.close();
  }
});

test("rejects diagnostics without a connected adapter", async () => {
  const service = new Ddt4allService({ zipPath: ZIP });
  await assert.rejects(
    () => service.read({ href: HREF, requests: ["DataRead.VIN"], protocol: "can" }),
    (err) => err instanceof Ddt4allError && err.code === "DDT4ALL_NO_ADAPTER"
  );
  service.close();
});

test("rejects an ECU without a CAN request/response pair", async () => {
  const h = await makeHarness();
  try {
    await assert.rejects(
      () =>
        h.service.read({
          href: "Cluster_C1AHS_ECU2_ETH_V4_20200217T140829.json",
          requests: ["DataRead.VIN"],
          protocol: "can",
        }),
      (err) => err instanceof Ddt4allError && /not usable over CAN/.test(err.message)
    );
  } finally {
    await h.close();
  }
});

test("expectsResponse keeps Renault 10C0 sessions response-bearing", () => {
  assert.equal(expectsResponse(Buffer.from("10C0", "hex")), true);
  assert.equal(expectsResponse(Buffer.from("1081", "hex")), true);
  assert.equal(expectsResponse(Buffer.from("31 81 0201", "hex".replace(/ /g, ""))), true);
  assert.equal(expectsResponse(Buffer.from("3E80", "hex")), false);
  assert.equal(expectsResponse(Buffer.from("3E00", "hex")), true);
});

test("reassembles multi-frame ISO-TP requests", async () => {
  const h = await makeHarness();
  try {
    const res = await h.service.read({
      href: "LPN_V1.7.json",
      requests: ["ReadData.Vehicle identifier values"],
      protocol: "can",
    });
    // The virtual ECU only implements single-DID identification reads; it must
    // still have received the complete 10-byte request and answered with NRC 31.
    assert.equal(res.ok, false);
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].nrc, 0x31);
    assert.equal(res.results[0].sentHex, "22681A681B681C681D");
  } finally {
    await h.close();
  }
});

test("reassembles a CAN-FD multi-frame response", async () => {
  const longVin = `VF1${"A".repeat(77)}`;
  const h = await makeHarness({ fdf: true, vin: longVin });
  try {
    const res = await h.service.read({ href: HREF, requests: ["DataRead.VIN"], protocol: "canfd" });
    assert.equal(res.ok, true);
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].values.VIN.display, Buffer.from(longVin.slice(0, 17)).toString("hex").toLowerCase());
  } finally {
    await h.close();
  }
});

test("probeAddress finds a responding ECU with TesterPresent", async () => {
  const h = await makeHarness();
  try {
    const result = await h.service.probeAddress({
      txId: 0x712,
      rxId: 0x732,
      ext: false,
      protocol: "can",
      timeoutMs: 200,
    });
    assert.equal(result.ok, true);
    assert.equal(result.responded, true);
    assert.equal(result.txIdHex, "0x712");
    assert.equal(result.rxIdHex, "0x732");
    assert.equal(result.pduHex, "7E00");
  } finally {
    await h.close();
  }
});

test("probeAddress reports a non-responding address", async () => {
  const h = await makeHarness();
  try {
    const started = Date.now();
    const result = await h.service.probeAddress({
      txId: 0x7a0,
      rxId: 0x7a8,
      ext: false,
      protocol: "can",
      timeoutMs: 100,
    });
    assert.equal(result.ok, false);
    assert.equal(result.responded, false);
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 2500);
  } finally {
    await h.close();
  }
});

test("probeAddress supports CAN-FD scan probes", async () => {
  const h = await makeHarness({ fdf: true });
  try {
    const result = await h.service.probeAddress({
      txId: 0x712,
      rxId: 0x732,
      ext: false,
      protocol: "canfd",
      timeoutMs: 200,
    });
    assert.equal(result.responded, true);
    assert.equal(result.ext, false);
  } finally {
    await h.close();
  }
});
