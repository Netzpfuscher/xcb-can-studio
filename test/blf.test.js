"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { BlfWriter, parseBlfBuffer } = require("../lib/blf");
const { DumpRecorder } = require("../lib/recorder");

test("writes and reads a BLF with classic, CAN-FD and marker objects", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcb-blf-"));
  const file = path.join(dir, "roundtrip.blf");
  try {
    const writer = new BlfWriter(file, { startTimestampSec: 1700000000, compressionLevel: 1 });
    writer.writeFrame(
      {
        canId: 0x28a,
        ext: false,
        dlc: 8,
        fdf: false,
        brs: false,
        esi: false,
        dataHex: "1122334455667788",
      },
      1700000000.01
    );
    writer.writeFrame(
      {
        canId: 0x1abcdef,
        ext: true,
        dlc: 64,
        fdf: true,
        brs: true,
        esi: false,
        dataHex: "AA".repeat(64),
      },
      1700000000.02
    );
    writer.writeMarker("hello BLF marker", 1700000000.015);
    writer.stop();

    const bytes = fs.readFileSync(file);
    assert.equal(bytes.toString("ascii", 0, 4), "LOGG");
    const parsed = parseBlfBuffer(bytes);
    assert.equal(parsed.frames.length, 2);
    assert.equal(parsed.markers.length, 1);
    assert.equal(parsed.frames[0].canId, 0x28a);
    assert.equal(parsed.frames[0].dataHex, "1122334455667788");
    assert.equal(parsed.frames[1].canId, 0x1abcdef);
    assert.equal(parsed.frames[1].ext, true);
    assert.equal(parsed.frames[1].fdf, true);
    assert.equal(parsed.frames[1].brs, true);
    assert.equal(parsed.frames[1].dlc, 64);
    assert.equal(parsed.frames[1].dataHex, "AA".repeat(64));
    assert.equal(parsed.markers[0].label, "hello BLF marker");
    assert.ok(parsed.markers[0].t > 0.004 && parsed.markers[0].t < 0.006);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DumpRecorder defaults to BLF and embeds markers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xcb-rec-"));
  try {
    const recorder = new DumpRecorder(dir);
    const started = recorder.start({ fileName: "recording.blf" });
    assert.equal(started.format, "blf");
    recorder.writeFrame({
      t: 0.01,
      canId: 0x123,
      ext: false,
      dlc: 2,
      fdf: false,
      brs: false,
      esi: false,
      dataHex: "CAFE",
    });
    recorder.injectMarker("recorded marker");
    const stopped = recorder.stop();
    assert.equal(stopped.active, false);
    assert.equal(stopped.markerCount, 1);
    const parsed = parseBlfBuffer(fs.readFileSync(path.join(dir, "recording.blf")));
    assert.equal(parsed.frames.length, 1);
    assert.equal(parsed.frames[0].canId, 0x123);
    assert.equal(parsed.frames[0].dataHex, "CAFE");
    assert.equal(parsed.markers.length, 1);
    assert.equal(parsed.markers[0].label, "recorded marker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
