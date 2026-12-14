"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createServer, ddt4all } = require("../server");

let server;
let base;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  ddt4all.close();
});

async function getJson(path) {
  const res = await fetch(`${base}${path}`);
  const body = await res.json();
  return { res, body };
}

test("serves a read-only ECU backup plan", async () => {
  const href = "A_IVI2_Audio_Amplifier_v1.1_20231031T153543.json";
  const { res, body } = await getJson(`/api/ddt4all/backup-plan?href=${encodeURIComponent(href)}`);
  assert.equal(res.status, 200);
  assert.equal(body.href, href);
  assert.ok(body.uniqueReadRequests > 5);
  assert.ok(body.requests.every((request) => /^[0-9A-F]+$/.test(request.sentbytes)));
});

test("saves and serves JSON and Pyren ECU backup files", async () => {
  const baseName = `unit-test-${Date.now()}`;
  const json = JSON.stringify({ schema: "xcb.ecu-backup", requests: [] });
  const pyren = "22F1A0:62F1A05B\n";
  const save = await fetch(`${base}/api/ddt4all/backup-save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseName, json, pyren }),
  });
  assert.equal(save.status, 200);
  const saved = await save.json();
  assert.equal(saved.files.length, 2);
  try {
    const byName = new Map(saved.files.map((file) => [file.name, file]));
    for (const [name, expected] of [[`${baseName}.json`, json], [`${baseName}.txt`, pyren]]) {
      const file = byName.get(name);
      assert.ok(file, `missing ${name}`);
      const res = await fetch(`${base}${file.url}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), expected);
    }
  } finally {
    for (const file of saved.files || []) {
      try { fs.unlinkSync(path.join(saved.folder, file.name)); } catch {}
    }
    try { fs.rmdirSync(saved.folder); } catch {}
  }
});

test("serves the DDT4all status endpoint", async () => {
  const { res, body } = await getJson("/api/ddt4all/status");
  assert.equal(res.status, 200);
  assert.equal(body.catalog.ok, true);
  assert.ok(body.catalog.entries > 5000);
  assert.ok(body.catalog.ecuDefinitions > 5000);
  assert.equal(body.adapter.connected, false);
});

test("serves cars, ECUs, ECU metadata and a layout screen", async () => {
  const cars = await getJson("/api/ddt4all/cars");
  assert.equal(cars.res.status, 200);
  const xcb = cars.body.cars.find((car) => car.code === "XCB");
  assert.ok(xcb);

  const ecus = await getJson("/api/ddt4all/ecus?car=XCB");
  assert.equal(ecus.res.status, 200);
  assert.ok(ecus.body.ecus.length > 100);

  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  const meta = await getJson(`/api/ddt4all/ecu?href=${encodeURIComponent(href)}`);
  assert.equal(meta.res.status, 200);
  assert.equal(meta.body.obd.txIdHex, "0x740");
  assert.equal(meta.body.layout.hasScreens, true);

  const screenName = meta.body.layout.screens[0].name;
  const screen = await getJson(
    `/api/ddt4all/screen?href=${encodeURIComponent(href)}&name=${encodeURIComponent(screenName)}`
  );
  assert.equal(screen.res.status, 200);
  assert.equal(screen.body.name, screenName);
  assert.ok(screen.body.stats.labels > 0);
});

test("serves ECU scan targets and rejects probes without an adapter", async () => {
  const targets = await getJson("/api/ddt4all/scan-targets?car=XCB");
  assert.equal(targets.res.status, 200);
  assert.ok(targets.body.targets.length > 30);
  assert.ok(targets.body.targets.some((target) => target.txIdHex === "0x745" && target.rxIdHex === "0x765"));
  assert.equal(targets.body.unmappedEcus, 0);

  const probe = await fetch(`${base}/api/ddt4all/scan-probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txId: "0x745", rxId: "0x765", ext: false, protocol: "can", timeoutMs: 100 }),
  });
  assert.equal(probe.status, 400);
  const body = await probe.json();
  assert.equal(body.code, "DDT4ALL_NO_ADAPTER");

  const identify = await fetch(`${base}/api/ddt4all/scan-identify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txId: "0x745", rxId: "0x765", ext: false, protocol: "can", timeoutMs: 100, hrefs: [] }),
  });
  assert.equal(identify.status, 400);
  assert.equal((await identify.json()).code, "DDT4ALL_NO_ADAPTER");
});

test("the Virtual adapter exposes emulated ECUs to scan, probe and read", async () => {
  const connect = await fetch(`${base}/api/adapter/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transport: "virtual", target: "virtual://xcb-canfd" }),
  });
  assert.equal(connect.status, 200);
  const connected = await connect.json();
  assert.ok(connected.snapshot.virtualEcus.length >= 6);

  const start = await fetch(`${base}/api/adapter/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nominalBitrate: 500000,
      nominalSamplePct: 75,
      enableFd: true,
      dataBitrate: 2000000,
      dataSamplePct: 75,
      mode: "normal",
    }),
  });
  assert.equal(start.status, 200);

  const targets = await getJson("/api/ddt4all/scan-targets?car=XCB");
  const virtualDefinitions = targets.body.targets.flatMap((target) => target.ecus).filter((ecu) => ecu.virtual);
  assert.ok(virtualDefinitions.length >= 6);
  assert.ok(targets.body.virtualEcus.length >= 6);
  const bcmTarget = targets.body.targets.find((target) => target.txIdHex === "0x745" && target.rxIdHex === "0x765");
  assert.ok(bcmTarget);

  const probe = await fetch(`${base}/api/ddt4all/scan-probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txId: "0x745", rxId: "0x765", ext: false, protocol: "can", timeoutMs: 500 }),
  });
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).responded, true);

  const identify = await fetch(`${base}/api/ddt4all/scan-identify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      txId: "0x745",
      rxId: "0x765",
      ext: false,
      protocol: "can",
      timeoutMs: 500,
      hrefs: bcmTarget.ecus.map((ecu) => ecu.href),
      project: "XCB",
    }),
  });
  assert.equal(identify.status, 200);
  const identifyBody = await identify.json();
  assert.equal(identifyBody.identification.ok, true);
  assert.equal(identifyBody.identity.diagVersion, "145");
  assert.ok(identifyBody.identity.supplier.includes("CONTINENTAL"));
  assert.ok(identifyBody.matches.some((match) => match.matchKind === "exact"));
  assert.ok(identifyBody.matches.some((match) => match.matchScore === 0));

  const read = await fetch(`${base}/api/ddt4all/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      href: "BCM_C1A_B3_DDT_51_v2_20211217T151107.json",
      requests: ["DataRead.AAM_FIRST_MOUNT_CF"],
      protocol: "can",
    }),
  });
  assert.equal(read.status, 200);
  const readBody = await read.json();
  assert.equal(readBody.ok, true);
  assert.equal(readBody.results[0].values.AAM_FIRST_MOUNT_CF.invalid, false);

  const disconnect = await fetch(`${base}/api/adapter/disconnect`, { method: "POST" });
  assert.equal(disconnect.status, 200);
});

test("serves the request explorer endpoints", async () => {
  const href = "ESC_X82___UDS___V1_9_20200730T164824.json";
  const list = await getJson(`/api/ddt4all/requests?href=${encodeURIComponent(href)}&search=Wheel&limit=5`);
  assert.equal(list.res.status, 200);
  assert.ok(list.body.total > 0);
  assert.ok(list.body.requests.length <= 5);

  const detail = await getJson(
    `/api/ddt4all/request?href=${encodeURIComponent(href)}&name=${encodeURIComponent(list.body.requests[0].name)}`
  );
  assert.equal(detail.res.status, 200);
  assert.equal(detail.body.request.name, list.body.requests[0].name);
});

test("serves graphics from ecu.zip", async () => {
  const res = await fetch(`${base}/api/ddt4all/graphic?name=${encodeURIComponent("multimedia/radio_2012_fascia.gif")}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/gif");
  const data = Buffer.from(await res.arrayBuffer());
  assert.equal(data.subarray(0, 3).toString("ascii"), "GIF");
});

test("release-serial is Windows-only", async () => {
  const res = await fetch(`${base}/api/adapter/release-serial`, { method: "POST" });
  if (process.platform === "win32") {
    assert.ok([200, 500].includes(res.status));
  } else {
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /only available on Windows/);
  }
});

test("rejects diagnostics without an adapter with a useful error", async () => {
  const res = await fetch(`${base}/api/ddt4all/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      href: "ESC_X82___UDS___V1_9_20200730T164824.json",
      requests: ["DataRead.Vehicle speed"],
      protocol: "can",
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, "DDT4ALL_NO_ADAPTER");
  assert.match(body.error, /No CAN adapter connected/);
});

test("returns 404 for unknown DDT4all endpoints", async () => {
  const res = await fetch(`${base}/api/ddt4all/does-not-exist`);
  assert.equal(res.status, 404);
});

test("still serves the main application page", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /XCB CAN Studio/);
});

test("workspace exposes the project XCB DBC and serves it", async () => {
  const { res, body } = await getJson("/api/workspace-files");
  assert.equal(res.status, 200);
  assert.ok(body.workspaceDir.endsWith("/workspace"));

  const dbc = body.dbcs.find((item) => item.name === "megane-etech-xcb.dbc");
  assert.ok(dbc, "project DBC should be listed in the workspace DBC picker");
  assert.ok(dbc.size > 1000);

  const file = await fetch(`${base}/api/workspace-file?name=megane-etech-xcb.dbc`);
  assert.equal(file.status, 200);
  const text = await file.text();
  assert.match(text, /VERSION "XCB_/);
});
