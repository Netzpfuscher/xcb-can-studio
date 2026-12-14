"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Ddt4allCatalog } = require("../lib/ddt4all/catalog");

const catalog = new Ddt4allCatalog({
  zipPath: path.join(__dirname, "..", "ecu_def", "ecu.zip"),
  projectsPath: path.join(__dirname, "..", "lib", "ddt4all", "projects.json"),
  maxCachedEcus: 4,
});

test.after(() => catalog.close());

test("lists cars with friendly DDT4all project names", () => {
  const cars = catalog.listCars();
  assert.ok(cars.length > 150);
  const xcb = cars.find((car) => car.code === "XCB");
  assert.ok(xcb);
  assert.equal(xcb.name, "Renault Megane E-Tech (EV)");
  assert.ok(xcb.ecuCount > 100);
  assert.ok(!cars.some((car) => car.code.startsWith("#")));
  const names = cars.map((c) => c.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
});

test("filters CAN ECUs for a car", () => {
  const ecus = catalog.listEcus("XCB");
  assert.ok(ecus.length > 100);
  for (const ecu of ecus) {
    assert.equal(ecu.protocol, "CAN");
    assert.ok(ecu.href.endsWith(".json"));
    assert.ok(ecu.ecuname);
  }
  assert.ok(catalog.listEcus("ALL").length >= ecus.length);
  assert.throws(() => catalog.listEcus(""), /Missing car/);
});

test("builds ECU scan targets from the DDT4all addressing map", () => {
  const scan = catalog.listScanTargets("XCB");
  assert.equal(scan.car, "XCB");
  assert.ok(scan.targets.length > 30);
  assert.ok(scan.totalAddresses > 20);
  assert.ok(scan.totalEcus > 150);
  assert.equal(scan.unmappedEcus, 0);
  const bcm = scan.targets.find((target) => target.txIdHex === "0x745" && target.rxIdHex === "0x765" && !target.ext);
  assert.ok(bcm, "expected the 11-bit BCM pair");
  assert.ok(bcm.ecus.some((ecu) => /BCM/.test(ecu.ecuname)));
  const extTarget = scan.targets.find((target) => target.ext);
  assert.ok(extTarget);
  assert.ok(extTarget.txId > 0x7ff);
  assert.ok(!scan.targets.some((target) => target.ecus.some((ecu) => ecu.address === "00")));
});

test("returns ECU metadata, layout index and session command", () => {
  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  const meta = catalog.getEcu(href);
  assert.equal(meta.href, href);
  assert.equal(meta.obd.protocol, "CAN");
  assert.equal(meta.obd.txIdHex, "0x740");
  assert.equal(meta.obd.rxIdHex, "0x760");
  assert.equal(meta.obd.ext, false);
  assert.equal(meta.supported, true);
  assert.equal(meta.layout.hasScreens, true);
  assert.ok(meta.layout.screens.length >= 10);
  assert.ok(meta.layout.categories.length >= 3);
  assert.ok(meta.requestCount > 100);
  assert.match(meta.session.commandHex, /^[0-9A-F]+$/);
});

test("returns a screen with only the requests and data it references", () => {
  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  const meta = catalog.getEcu(href);
  const screenName = meta.layout.screens[0].name;
  const screen = catalog.getScreen(href, screenName);
  assert.equal(screen.name, screenName);
  assert.ok(screen.screen.width > 0);
  assert.ok(screen.screen.height > 0);
  assert.ok(screen.stats.labels > 0);
  assert.ok(Object.keys(screen.requests).length > 0);
  for (const [name, request] of Object.entries(screen.requests)) {
    assert.equal(request.name, name);
    assert.ok(typeof request.sentbytes === "string");
    assert.ok(Object.keys(request.sendbyte_dataitems).length + Object.keys(request.receivebyte_dataitems).length >= 0);
  }
  assert.throws(() => catalog.getScreen(href, "definitely-not-a-screen"), /Unknown layout screen/);
});

test("lists, searches and resolves request definitions for the request explorer", () => {
  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  const page = catalog.listRequests(href, { limit: 10 });
  assert.ok(page.total > 100);
  assert.equal(page.requests.length, 10);
  const filtered = catalog.listRequests(href, { search: "WheelSpeed", limit: 5 });
  assert.ok(filtered.total > 0);
  assert.ok(filtered.requests.every((r) => /wheelspeed|22/i.test(r.name + r.sentbytes)));

  const detail = catalog.getRequest(href, page.requests[0].name);
  assert.equal(detail.request.name, page.requests[0].name);
  assert.ok(Array.isArray(detail.inputs));
  assert.ok(Array.isArray(detail.receive));
  assert.throws(() => catalog.getRequest(href, "no such request"), /Unknown request/);
});

test("serves layout images from the ECU database", () => {
  const graphic = catalog.getGraphic("multimedia/radio_2012_fascia.gif");
  assert.ok(graphic);
  assert.equal(graphic.contentType, "image/gif");
  assert.ok(graphic.data.length > 1000);
  assert.equal(catalog.getGraphic("nope/nope"), null);
});

test("handles ECUs with an empty layout via the request explorer", () => {
  const href = "IC470_IC470_E003_01.01.33.ddt_20180709T112414.json";
  const meta = catalog.getEcu(href);
  assert.equal(meta.layout.hasScreens, false);
  assert.ok(meta.requestCount > 0 || meta.dataCount > 0);
  const page = catalog.listRequests(href, { limit: 5 });
  assert.ok(page.total > 0);
});

test("reports a clear error for an unknown ECU href", () => {
  assert.throws(() => catalog.getEcu("../../etc/passwd"), /Unknown ECU definition/);
});

test("builds a pyren-style read-only ECU backup plan", () => {
  const href = "A_IVI2_Audio_Amplifier_v1.1_20231031T153543.json";
  const plan = catalog.getBackupPlan(href);
  assert.equal(plan.href, href);
  assert.ok(plan.totalRequests > plan.uniqueReadRequests);
  assert.ok(plan.uniqueReadRequests > 5);
  assert.ok(plan.requests.length === plan.uniqueReadRequests);
  const seen = new Set();
  for (const request of plan.requests) {
    assert.match(request.sentbytes, /^[0-9A-F]+$/);
    assert.ok(["12", "17", "19", "1A", "21", "22", "23"].includes(request.service));
    if (request.service === "19") assert.ok(request.sentbytes.startsWith("1902"));
    assert.ok(!seen.has(request.sentbytes), "backup plan must deduplicate request bytes");
    seen.add(request.sentbytes);
    assert.ok(request.name);
    assert.ok(Array.isArray(request.aliases) && request.aliases.includes(request.name));
  }
});
