"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { VirtualAdapter } = require("../lib/virtualAdapter");
const { ObdInterface } = require("../lib/obd/obdInterface");
const { Ddt4allService } = require("../lib/ddt4all/service");
const { createVirtualEcus } = require("../lib/ddt4all/virtualEcus");

const ZIP = path.join(__dirname, "..", "ecu_def", "ecu.zip");
const BCM_HREF = "BCM_C1A_B3_DDT_51_v2_20211217T151107.json";

let harness;

test.before(async () => {
  const adapter = new VirtualAdapter();
  await adapter.connect();
  adapter.streaming = true;
  adapter.enableFd = true;
  adapter.mode = "normal";
  const service = new Ddt4allService({
    getAdapter: () => adapter,
    getObd: () => obd,
    zipPath: ZIP,
  });
  const catalog = service.getCatalog();
  const virtualEcus = createVirtualEcus(adapter, { catalog });
  const obd = new ObdInterface(adapter, { fdf: false });
  harness = {
    adapter,
    service,
    catalog,
    virtualEcus,
    obd,
    async close() {
      for (const ecu of virtualEcus) ecu.destroy();
      service.close();
      obd.destroy();
      await adapter.disconnect();
    },
  };
});

test.after(async () => {
  if (harness) await harness.close();
});

test("creates a set of DDT4all virtual ECUs plus a standard OBD-II ECM", () => {
  const infos = harness.virtualEcus.map((ecu) => ecu.getInfo());
  assert.ok(infos.length >= 6);
  assert.ok(infos.some((info) => /Body Control Module/.test(info.name) && info.txIdHex === "0x765"));
  assert.ok(infos.some((info) => /ESC/.test(info.name) && info.ext === true));
  assert.ok(infos.some((info) => /Battery Controller/.test(info.name) && info.ext === true));
  assert.ok(infos.some((info) => /Front Camera/.test(info.name) && info.txIdHex === "0x7DD"));
  assert.ok(infos.some((info) => info.kind === "obd" && info.txIdHex === "0x7E8"));
  assert.equal(harness.adapter.virtualBus.nodes.size, harness.virtualEcus.length);
});

test("ECU scan probes find the virtual ECUs on both 11-bit and 29-bit addresses", async () => {
  const bcm = await harness.service.probeAddress({
    txId: "0x745",
    rxId: "0x765",
    ext: false,
    protocol: "can",
    timeoutMs: 300,
  });
  assert.equal(bcm.responded, true);
  assert.equal(bcm.pduHex, "7E00");

  const esc = await harness.service.probeAddress({
    txId: "0x18DA2DF1",
    rxId: "0x18DAF12D",
    ext: true,
    protocol: "can",
    timeoutMs: 300,
  });
  assert.equal(esc.responded, true);
  assert.equal(esc.ext, true);
});

test("DDT4all reads receive synthetic, decodable values", async () => {
  const result = await harness.service.read({
    href: BCM_HREF,
    requests: ["DataRead.AAM_FIRST_MOUNT_CF"],
    protocol: "can",
  });
  assert.equal(result.ok, true);
  const first = result.results.find((entry) => entry.request === "DataRead.AAM_FIRST_MOUNT_CF");
  assert.equal(first.ok, true);
  assert.equal(first.values.AAM_FIRST_MOUNT_CF.invalid, false);
  assert.ok(["true", "false"].includes(first.values.AAM_FIRST_MOUNT_CF.display));
});

test("DDT4all writes are reflected by subsequent reads", async () => {
  const write = await harness.service.execute({
    href: BCM_HREF,
    protocol: "can",
    requests: [{ name: "DataWrite.AAM_FIRST_MOUNT_CF", values: { AAM_FIRST_MOUNT_CF: "true" } }],
  });
  assert.equal(write.ok, true);
  assert.equal(write.results[0].sentHex, "2E058380");

  let read = await harness.service.read({
    href: BCM_HREF,
    requests: ["DataRead.AAM_FIRST_MOUNT_CF"],
    protocol: "can",
  });
  assert.equal(read.results[0].values.AAM_FIRST_MOUNT_CF.display, "true");

  const writeFalse = await harness.service.execute({
    href: BCM_HREF,
    protocol: "can",
    requests: [{ name: "DataWrite.AAM_FIRST_MOUNT_CF", values: { AAM_FIRST_MOUNT_CF: "false" } }],
  });
  assert.equal(writeFalse.ok, true);
  assert.equal(writeFalse.results[0].sentHex, "2E058300");
  read = await harness.service.read({
    href: BCM_HREF,
    requests: ["DataRead.AAM_FIRST_MOUNT_CF"],
    protocol: "can",
  });
  assert.equal(read.results[0].values.AAM_FIRST_MOUNT_CF.display, "false");
});

test("virtual ECUs answer CAN-FD requests and multi-frame responses", async () => {
  const result = await harness.service.read({
    href: BCM_HREF,
    requests: ["DataRead.AAM_FIRST_MOUNT_CF", "DataRead.VIN"],
    protocol: "canfd",
  });
  assert.equal(result.ok, true);
  const first = result.results.find((entry) => entry.request === "DataRead.AAM_FIRST_MOUNT_CF");
  assert.equal(first.ok, true);
  assert.equal(first.values.AAM_FIRST_MOUNT_CF.invalid, false);
});

test("the standard OBD-II virtual ECM answers VIN, DTC and PID requests", async () => {
  const vin = await harness.obd.uds.readDataByIdentifier(0x7e0, 0x7e8, 0xf190);
  assert.equal(vin.items[0].ascii, "VF1VIRTUAL0000001");

  const dtcs = await harness.obd.uds.readDtcByStatusMask(0x7e0, 0x7e8, 0xff);
  assert.ok(Array.isArray(dtcs.dtcs));
  assert.equal(dtcs.dtcs.length, 2);

  const speed = await harness.obd.uds.obdReadPid(0x7e0, 0x7e8, 0x01, 0x0d);
  assert.equal(speed.value, 64);
});

test("virtual traffic generator targets 2000 fps and covers known XCB signals", () => {
  const adapter = new VirtualAdapter();
  assert.equal(adapter.frameRate, 2000);
  const frames = adapter._buildSampleFrames(1.0);
  assert.ok(frames.length >= 39);
  const ids = new Set(frames.map((frame) => frame.canId));
  for (const id of [0x28a, 0x289, 0x075, 0x0ab, 0x429, 0x61a, 0x470, 0x472, 0x5c2, 0x6c9, 0x5f7, 0x700]) {
    assert.ok(ids.has(id), `missing virtual frame 0x${id.toString(16)}`);
  }
});
