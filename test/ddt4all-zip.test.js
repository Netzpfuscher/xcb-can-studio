"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");

const { ZipArchive } = require("../lib/ddt4all/zipArchive");

const ZIP = path.join(__dirname, "..", "ecu_def", "ecu.zip");

test("opens the DDT4all ecu.zip central directory without extracting it", () => {
  assert.ok(fs.existsSync(ZIP), `missing test fixture ${ZIP}`);
  const zip = new ZipArchive(ZIP);
  try {
    const entries = zip.list();
    assert.ok(entries.length > 5000, `expected >5000 entries, got ${entries.length}`);
    assert.ok(zip.has("db.json"));
    assert.ok(entries.filter((n) => n.endsWith(".json.layout")).length > 2000);
  } finally {
    zip.close();
  }
});

test("reads and parses db.json and an ECU definition", () => {
  const zip = new ZipArchive(ZIP);
  try {
    const db = JSON.parse(zip.readText("db.json"));
    assert.equal(typeof db, "object");
    assert.ok(Object.keys(db).length > 2000);
    const first = Object.keys(db).find((name) => name.toLowerCase().endsWith(".json") && !name.endsWith(".layout"));
    const ecu = JSON.parse(zip.readText(first));
    assert.equal(typeof ecu, "object");
    assert.ok(Array.isArray(ecu.requests));
  } finally {
    zip.close();
  }
});

test("resolves DDT4all graphics paths case-insensitively", () => {
  const zip = new ZipArchive(ZIP);
  try {
    const entry = zip.resolveGraphic("multimedia/radio_2012_fascia.gif");
    assert.equal(entry, "graphics/multimedia/radio_2012_fascia.gif");
    const data = zip.read("graphics/multimedia/radio_2012_fascia.gif");
    assert.ok(data && data.length > 100);
    assert.equal(data.subarray(0, 3).toString("ascii"), "GIF");
    assert.equal(zip.resolveGraphic("does/not/exist"), null);
  } finally {
    zip.close();
  }
});

test("rejects a non-ZIP file", () => {
  const tmp = path.join(__dirname, "fixtures", "not-a-zip.bin");
  fs.writeFileSync(tmp, "not a zip");
  const zip = new ZipArchive(tmp);
  assert.throws(() => zip.list(), /end-of-central-directory/i);
  zip.close();
  fs.unlinkSync(tmp);
});
