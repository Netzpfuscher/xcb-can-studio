"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { dlcToLen } = require("./bitTiming");
const { parseBlfBuffer } = require("./blf");

function parseTraceForReplay(text) {
  const frames = [];
  const ascRe = /^\s*(\d+\.\d+)\s+(\d+)\s+([0-9a-fA-Fx]+)\s+(?:Rx|Tx)\s+d\s+(\d+)\s+((?:[0-9a-fA-F]{2}\s*)+)/;
  const ascFdRe = /^\s*(\d+\.\d+)\s+CANFD\s+(\d+)\s+(?:Rx|Tx)\s+([0-9a-fA-Fx]+)\s+(\d+)\s+(\d+)\s+([0-9a-fA-F]+)\s+(\d+)\s+((?:[0-9a-fA-F]{2}\s*)*)/i;
  const candumpFdRe = /^\s*\((\d+\.\d+)\)\s+(\S+)\s+([0-9a-fA-F]+)##([0-9a-fA-F])([0-9a-fA-F]*)/;
  const candumpRe = /^\s*\((\d+\.\d+)\)\s+(\S+)\s+([0-9a-fA-F]+)#([0-9a-fA-F]*)/;

  let isCandump = false;
  for (const line of text.split(/\r?\n/)) {
    const mAscFd = ascFdRe.exec(line);
    if (mAscFd) {
      const t = Number(mAscFd[1]);
      const idStr = mAscFd[3];
      const ext = idStr.toLowerCase().endsWith("x");
      const canId = parseInt(idStr.replace(/[xX]$/, ""), 16);
      const brs = Number(mAscFd[4]) !== 0;
      const dataLen = Number(mAscFd[7]);
      const dataHex = mAscFd[8].trim().split(/\s+/).filter(Boolean).slice(0, dataLen).join("").toUpperCase();
      frames.push({ t, canId, ext: ext || canId > 0x7ff, rtr: false, fdf: true, brs, dataHex });
      continue;
    }

    const mAsc = ascRe.exec(line);
    if (mAsc) {
      const t = Number(mAsc[1]);
      const idStr = mAsc[3];
      const ext = idStr.toLowerCase().endsWith("x");
      const canId = parseInt(idStr.replace(/[xX]$/, ""), 16);
      const dlc = Number(mAsc[4]);
      const dataHex = mAsc[5].trim().split(/\s+/).slice(0, dlc).join("").toUpperCase();
      frames.push({ t, canId, ext: ext || canId > 0x7ff, rtr: false, fdf: false, brs: false, dataHex });
      continue;
    }

    const mCdFd = candumpFdRe.exec(line);
    if (mCdFd) {
      isCandump = true;
      const t = Number(mCdFd[1]);
      const idStr = mCdFd[3];
      const canId = parseInt(idStr, 16);
      const flags = parseInt(mCdFd[4], 16);
      const dataHex = mCdFd[5].toUpperCase();
      frames.push({ t, canId, ext: idStr.length > 3 || canId > 0x7ff, rtr: false, fdf: true, brs: (flags & 1) !== 0, dataHex });
      continue;
    }

    const mCd = candumpRe.exec(line);
    if (mCd) {
      isCandump = true;
      const t = Number(mCd[1]);
      const idStr = mCd[3];
      const canId = parseInt(idStr, 16);
      const body = mCd[4].toUpperCase();
      if (body.startsWith("R")) {
        const dlc = parseInt(body.slice(1) || "0", 10) || 0;
        frames.push({ t, canId, ext: idStr.length > 3 || canId > 0x7ff, rtr: true, fdf: false, brs: false, dlc, dataHex: "" });
      } else {
        frames.push({ t, canId, ext: idStr.length > 3 || canId > 0x7ff, rtr: false, fdf: false, brs: false, dataHex: body });
      }
    }
  }

  frames.sort((a, b) => a.t - b.t);
  if (frames.length > 0 && (isCandump || frames[0].t > 1000)) {
    const t0 = frames[0].t;
    for (const f of frames) f.t -= t0;
  }
  return frames;
}

class LogReplayer extends EventEmitter {
  constructor(workspaceDir) {
    super();
    this.workspaceDir = workspaceDir;
    this.active = false;
    this.paused = false;
    this.fileName = "";
    this.frames = [];
    this.index = 0;
    this.sentCount = 0;
    this.errorCount = 0;
    this.speed = 1.0;
    this.loop = false;
    this.timer = null;
    this.getAdapter = null;
    this.wallStartMs = 0;
    this.traceStartT = 0;
  }

  start({ fileName, speed = 1.0, loop = false, filterIds = [], getAdapter }) {
    this.stop();
    const base = path.basename(String(fileName || ""));
    const full = path.join(this.workspaceDir, base);
    if (!base || !fs.existsSync(full)) throw new Error(`Trace file not found: ${fileName}`);

    let frames;
    if (base.toLowerCase().endsWith(".blf")) {
      frames = parseBlfBuffer(fs.readFileSync(full)).frames;
    } else {
      frames = parseTraceForReplay(fs.readFileSync(full, "utf8"));
    }
    if (Array.isArray(filterIds) && filterIds.length > 0) {
      const allow = new Set(filterIds);
      frames = frames.filter((f) => allow.has(f.canId));
    }
    if (frames.length === 0) throw new Error("No frames to replay (or all filtered out)");

    this.fileName = base;
    this.frames = frames;
    this.index = 0;
    this.sentCount = 0;
    this.errorCount = 0;
    this.speed = Math.max(0.05, Number(speed) || 1.0);
    this.loop = Boolean(loop);
    this.getAdapter = getAdapter;
    this.active = true;
    this.paused = false;
    this.traceStartT = frames[0].t;
    this.wallStartMs = Date.now();

    this._scheduleNext();
    return this.getStatus();
  }

  pause() {
    if (!this.active || this.paused) return this.getStatus();
    this.paused = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.emit("status", this.getStatus());
    return this.getStatus();
  }

  resume() {
    if (!this.active || !this.paused) return this.getStatus();
    this.paused = false;
    const curT = this.frames[this.index]?.t ?? this.traceStartT;
    this.traceStartT = curT;
    this.wallStartMs = Date.now();
    this._scheduleNext();
    this.emit("status", this.getStatus());
    return this.getStatus();
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const wasActive = this.active;
    this.active = false;
    this.paused = false;
    if (wasActive) this.emit("status", this.getStatus());
    return this.getStatus();
  }

  _scheduleNext() {
    if (!this.active || this.paused) return;
    if (this.index >= this.frames.length) {
      if (this.loop) {
        this.index = 0;
        this.traceStartT = this.frames[0].t;
        this.wallStartMs = Date.now();
      } else {
        this.stop();
        return;
      }
    }

    const nextFr = this.frames[this.index];
    const targetElapsedMs = ((nextFr.t - this.traceStartT) * 1000) / this.speed;
    const actualElapsedMs = Date.now() - this.wallStartMs;
    const waitMs = Math.max(0, Math.min(2000, targetElapsedMs - actualElapsedMs));

    this.timer = setTimeout(() => this._pump(), waitMs);
  }

  async _pump() {
    if (!this.active || this.paused) return;
    const adapter = this.getAdapter?.();
    if (!adapter?.streaming) {
      this.errorCount++;
      this.emit("log", { level: "error", message: "Replay stopped: adapter is not streaming" });
      this.stop();
      return;
    }

    // Send any frames due right now (capped per tick to avoid starving event loop)
    let burst = 0;
    while (this.active && !this.paused && this.index < this.frames.length && burst < 40) {
      const fr = this.frames[this.index];
      const dueMs = ((fr.t - this.traceStartT) * 1000) / this.speed;
      if (Date.now() - this.wallStartMs + 1 < dueMs) break;

      this.index++;
      burst++;
      try {
        await adapter.sendFrame(fr);
        this.sentCount++;
      } catch (err) {
        this.errorCount++;
        if (this.errorCount <= 5) {
          this.emit("log", { level: "warn", message: `Replay TX error: ${err.message}` });
        }
      }
    }

    if (this.sentCount % 50 === 0 || this.index >= this.frames.length) {
      this.emit("status", this.getStatus());
    }
    this._scheduleNext();
  }

  getStatus() {
    const total = this.frames.length;
    const curT = this.frames[Math.min(this.index, Math.max(0, total - 1))]?.t ?? 0;
    const totalT = total > 0 ? this.frames[total - 1].t - this.frames[0].t : 0;
    return {
      active: this.active,
      paused: this.paused,
      fileName: this.fileName,
      index: this.index,
      totalFrames: total,
      sentCount: this.sentCount,
      errorCount: this.errorCount,
      currentT: Number(curT.toFixed(3)),
      totalDuration: Number(totalT.toFixed(3)),
      speed: this.speed,
      loop: this.loop,
    };
  }
}

module.exports = { LogReplayer, parseTraceForReplay };
