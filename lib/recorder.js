"use strict";

const fs = require("fs");
const path = require("path");
const { lenToDlc } = require("./bitTiming");
const { BlfWriter } = require("./blf");

class DumpRecorder {
  constructor(workspaceDir) {
    this.workspaceDir = workspaceDir;
    this.stream = null;
    this.active = false;
    this.paused = false;
    this.fileName = "";
    this.filePath = "";
    this.format = "blf";
    this.blf = null;
    this.startTimeMs = 0;
    this.frameCount = 0;
    this.markerCount = 0;
    this.bytesWritten = 0;
  }

  start({ format = "blf", fileName = "" }) {
    if (this.active) this.stop();

    const requested = String(format || "blf").toLowerCase();
    const safeExt = requested === "asc" ? ".asc" : requested === "candump" ? ".candump" : ".blf";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    let base = fileName ? path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, "_") : `live_${stamp}${safeExt}`;
    if (!base.endsWith(".asc") && !base.endsWith(".candump") && !base.endsWith(".blf") && !base.endsWith(".log")) {
      base += safeExt;
    }

    const lower = base.toLowerCase();
    this.format = lower.endsWith(".asc")
      ? "asc"
      : lower.endsWith(".candump")
      ? "candump"
      : lower.endsWith(".blf")
      ? "blf"
      : requested === "asc"
      ? "asc"
      : "candump";
    this.fileName = base;
    this.filePath = path.join(this.workspaceDir, base);
    this.startTimeMs = Date.now();
    this.frameCount = 0;
    this.markerCount = 0;
    this.bytesWritten = 0;
    this.stream = null;
    this.blf = null;

    if (this.format === "blf") {
      this.blf = new BlfWriter(this.filePath, {
        compressionLevel: 1,
        startTimestampSec: this.startTimeMs / 1000,
      });
    } else {
      this.stream = fs.createWriteStream(this.filePath, { encoding: "utf8" });
    }
    this.active = true;
    this.paused = false;

    if (this.format === "asc") {
      const d = new Date();
      const hdr =
        `date ${d.toString()}\n` +
        `base hex  timestamps absolute\n` +
        `internal events logged\n` +
        `// XCB CAN Studio Live Recording\n` +
        `Begin Triggerblock ${d.toString()}\n` +
        `   0.000000 Start of measurement\n`;
      this.stream.write(hdr);
      this.bytesWritten += Buffer.byteLength(hdr);
    }

    return this.getStatus();
  }

  pause() {
    if (!this.active || this.paused) return this.getStatus();
    this.paused = true;
    this._writeComment("RECORDING PAUSED");
    return this.getStatus();
  }

  resume() {
    if (!this.active || !this.paused) return this.getStatus();
    this.paused = false;
    this._writeComment("RECORDING RESUMED");
    return this.getStatus();
  }

  injectMarker(label = "") {
    this.markerCount++;
    const cleanLabel = String(label || `Marker #${this.markerCount}`).replace(/[\r\n]+/g, " ").trim();
    const now = Date.now();
    const relSec = this.active ? Math.max(0, (now - this.startTimeMs) / 1000) : 0;
    const epochSec = now / 1000;

    if (this.active && this.blf) {
      this.blf.writeMarker(cleanLabel, now / 1000);
      this.bytesWritten = this.blf.bytesWritten;
    } else if (this.active && this.stream) {
      let line;
      if (this.format === "asc") {
        line = `${relSec.toFixed(6).padStart(11, " ")} // MARKER #${this.markerCount}: ${cleanLabel} (${new Date(now).toISOString()})\n`;
      } else {
        line = `# (${epochSec.toFixed(6)}) MARKER #${this.markerCount}: ${cleanLabel} (${new Date(now).toISOString()})\n`;
      }
      this.stream.write(line);
      this.bytesWritten += Buffer.byteLength(line);
    }

    return {
      index: this.markerCount,
      label: cleanLabel,
      t: relSec,
      epochSec,
      isoTime: new Date(now).toISOString(),
      recordedToFile: Boolean(this.active),
      status: this.getStatus(),
    };
  }

  _writeComment(msg) {
    if (!this.stream && !this.blf) return;
    const now = Date.now();
    const relSec = Math.max(0, (now - this.startTimeMs) / 1000);
    const epochSec = now / 1000;
    const line =
      this.format === "asc"
        ? `${relSec.toFixed(6).padStart(11, " ")} // ${msg} (${new Date(now).toISOString()})\n`
        : `# (${epochSec.toFixed(6)}) ${msg} (${new Date(now).toISOString()})\n`;
    if (this.blf) {
      this.blf.writeMarker(msg, now / 1000);
      this.bytesWritten = this.blf.bytesWritten;
    } else {
      this.stream.write(line);
      this.bytesWritten += Buffer.byteLength(line);
    }
  }

  writeFrame(frame) {
    if (!this.active || this.paused || (!this.stream && !this.blf)) return;
    const relSec = Math.max(0, frame.t ?? (Date.now() - this.startTimeMs) / 1000);
    const idHex = frame.ext
      ? frame.canId.toString(16).toUpperCase().padStart(8, "0")
      : frame.canId.toString(16).toUpperCase().padStart(3, "0");
    const rawHex = (frame.dataHex || "").toUpperCase();
    const byteLen = Math.floor(rawHex.length / 2);

    if (this.blf) {
      const timestamp = frame.epochSec ?? this.startTimeMs / 1000 + relSec;
      this.blf.writeFrame(frame, timestamp);
      this.frameCount++;
      this.bytesWritten = this.blf.bytesWritten;
      return;
    }

    let line = "";
    if (this.format === "candump") {
      const epochSec = frame.epochSec ?? this.startTimeMs / 1000 + relSec;
      if (frame.fdf) {
        const flags = (frame.brs ? 1 : 0) | (frame.esi ? 2 : 0) | 4;
        line = `(${epochSec.toFixed(6)}) xcb0 ${idHex}##${flags.toString(16).toUpperCase()}${rawHex}\n`;
      } else if (frame.rtr) {
        line = `(${epochSec.toFixed(6)}) xcb0 ${idHex}#R${frame.dlc ?? byteLen}\n`;
      } else {
        line = `(${epochSec.toFixed(6)}) xcb0 ${idHex}#${rawHex}\n`;
      }
    } else {
      const idCol = (frame.ext ? `${idHex}x` : idHex.toLowerCase()).padEnd(15, " ");
      const spaced = rawHex.match(/.{1,2}/g)?.join(" ") || "";
      if (frame.fdf) {
        const dlcCode = lenToDlc(byteLen).toString(16);
        const brsBit = frame.brs ? 1 : 0;
        const esiBit = frame.esi ? 1 : 0;
        const edlBit = 1;
        line = `${relSec.toFixed(6).padStart(11, " ")} CANFD 1 Rx   ${idCol} ${brsBit} ${esiBit} ${dlcCode} ${byteLen} ${spaced}    0 0 0 0 0 ${edlBit}\n`;
      } else {
        const dir = frame.rtr ? "Rx   r" : "Rx   d";
        line = `${relSec.toFixed(6).padStart(11, " ")} 1  ${idCol} ${dir} ${byteLen} ${spaced}   Length = 0 BitCount = 0 ID = ${frame.canId}\n`;
      }
    }

    this.stream.write(line);
    this.frameCount++;
    this.bytesWritten += Buffer.byteLength(line);
  }

  stop() {
    if (!this.active) return this.getStatus();
    if (this.blf) {
      this.blf.stop();
      this.bytesWritten = this.blf.bytesWritten;
      this.blf = null;
    }
    if (this.stream) {
      if (this.format === "asc") {
        const endLine = "End TriggerBlock\n";
        this.stream.write(endLine);
        this.bytesWritten += Buffer.byteLength(endLine);
      }
      this.stream.end();
      this.stream = null;
    }
    this.active = false;
    this.paused = false;
    return this.getStatus();
  }

  getStatus() {
    return {
      active: this.active,
      paused: this.paused,
      format: this.format,
      fileName: this.fileName,
      frameCount: this.frameCount,
      markerCount: this.markerCount,
      bytesWritten: this.bytesWritten,
    };
  }
}

module.exports = { DumpRecorder };
