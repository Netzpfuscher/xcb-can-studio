"use strict";

const path = require("path");
const { EventEmitter } = require("events");
const { spawn, execFile } = require("child_process");
const { calculateBitTiming } = require("./bitTiming");

const BRIDGE_PATH = path.join(__dirname, "candlelight_bridge.py");

function getPythonBin() {
  return process.platform === "win32" ? "python" : "python3";
}

function scanCandlelightDevices() {
  return new Promise((resolve) => {
    execFile(getPythonBin(), [BRIDGE_PATH, "--scan"], { timeout: 5000 }, (err, stdout) => {
      if (err || !stdout.trim()) return resolve([]);
      try {
        const res = JSON.parse(stdout.trim().split(/\r?\n/).pop());
        resolve(res.devices || []);
      } catch {
        resolve([]);
      }
    });
  });
}

class CandlelightAdapter extends EventEmitter {
  constructor() {
    super();
    this.transport = "candlelight";
    this.proc = null;
    this.connected = false;
    this.streaming = false;
    this.info = null;
    this.reqSeq = 1;
    this.pending = new Map();
    this.rxBuf = "";
    this.busStatus = {
      state: "Stopped",
      busLoadPct: 0,
      rxErr: 0,
      txErr: 0,
      lastError: "",
    };
  }

  async _ensureProc() {
    if (this.proc) return;
    this.proc = spawn(getPythonBin(), [BRIDGE_PATH], { stdio: ["pipe", "pipe", "pipe"] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Candlelight bridge startup timeout")), 5000);
      const onData = (chunk) => {
        this.rxBuf += chunk.toString("utf8");
        let idx;
        while ((idx = this.rxBuf.indexOf("\n")) !== -1) {
          const line = this.rxBuf.slice(0, idx).trim();
          this.rxBuf = this.rxBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === "ready") {
            clearTimeout(timer);
            this.proc.stdout.off("data", onData);
            this.proc.stdout.on("data", (c) => this._onStdout(c));
            resolve();
            return;
          }
        }
      };
      this.proc.stdout.on("data", onData);
      this.proc.stderr.on("data", (d) => this.emit("log", { level: "error", message: d.toString().trim() }));
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        this.proc = null;
        this.connected = false;
        this.streaming = false;
        for (const p of this.pending.values()) p.reject(new Error(`Bridge exited (${code})`));
        this.pending.clear();
        reject(new Error(`Candlelight bridge exited (${code})`));
      });
    });
  }

  _onStdout(chunk) {
    this.rxBuf += chunk.toString("utf8");
    let idx;
    while ((idx = this.rxBuf.indexOf("\n")) !== -1) {
      const line = this.rxBuf.slice(0, idx).trim();
      this.rxBuf = this.rxBuf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      if (msg.type === "reply") {
        const p = this.pending.get(msg.reqId);
        if (p) {
          this.pending.delete(msg.reqId);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(msg.error || "Candlelight command failed"));
        }
      } else if (msg.type === "frame") {
        this.emit("frame", msg);
      } else if (msg.type === "status") {
        Object.assign(this.busStatus, {
          state: msg.state ?? this.busStatus.state,
          busLoadPct: msg.busLoadPct ?? this.busStatus.busLoadPct,
          rxErr: msg.rxErr ?? this.busStatus.rxErr,
          txErr: msg.txErr ?? this.busStatus.txErr,
          lastError: msg.lastError ?? this.busStatus.lastError,
        });
        this.emit("status", this.busStatus);
      } else if (msg.type === "log") {
        this.emit("log", msg);
      }
    }
  }

  _call(payload) {
    if (!this.proc?.stdin.writable) return Promise.reject(new Error("Bridge not running"));
    const reqId = this.reqSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`Candlelight request ${payload.op} timed out`));
      }, 4000);
      this.pending.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(JSON.stringify({ ...payload, reqId }) + "\n");
    });
  }

  async connect(deviceIdOrIndex) {
    await this._ensureProc();
    let idx = 0;
    if (typeof deviceIdOrIndex === "string" && deviceIdOrIndex.startsWith("candle:")) {
      idx = Number(deviceIdOrIndex.split(":")[1]) || 0;
    } else if (Number.isFinite(Number(deviceIdOrIndex))) {
      idx = Number(deviceIdOrIndex);
    }
    const res = await this._call({ op: "connect", index: idx });
    this.connected = true;
    this.info = res.info;
    return this.info;
  }

  async configureAndStart(cfg) {
    if (!this.connected || !this.info) throw new Error("Candlelight adapter is not connected");
    const fclkHz = (this.info.clockMhz || 160) * 1_000_000;
    const nomTiming = calculateBitTiming(
      fclkHz,
      Number(cfg.nominalBitrate) || 500000,
      Number(cfg.nominalSamplePct) || 75,
      this.info.limits?.nominal
    );
    if (!nomTiming) throw new Error(`Cannot compute nominal timing for ${cfg.nominalBitrate} bps`);

    this.enableFd = Boolean(cfg.enableFd);
    let dataTiming = null;
    if (cfg.enableFd) {
      if (!this.info.supportsFd) throw new Error("Adapter does not support CAN-FD");
      dataTiming = calculateBitTiming(
        fclkHz,
        Number(cfg.dataBitrate) || 2000000,
        Number(cfg.dataSamplePct) || 75,
        this.info.limits?.data
      );
      if (!dataTiming) throw new Error(`Cannot compute data timing for ${cfg.dataBitrate} bps`);
    }

    await this._call({
      op: "configure_start",
      nominal: nomTiming,
      data: dataTiming,
      enableFd: Boolean(cfg.enableFd),
      mode: cfg.mode || "normal",
      autoRetransmit: cfg.autoRetransmit !== false,
      autoRecover: cfg.autoRecover !== false,
      busloadIntervalMs: Number(cfg.busloadIntervalMs) || 1000,
    });

    this.streaming = true;
    this.busStatus.state = "Active";
    this.emit("status", this.busStatus);
    return { nominalTiming: nomTiming, dataTiming };
  }

  async stop() {
    if (!this.connected) return;
    await this._call({ op: "stop" });
    this.streaming = false;
    this.busStatus.state = "Stopped";
    this.busStatus.busLoadPct = 0;
    this.emit("status", this.busStatus);
  }

  async identify(blink) {
    if (!this.connected) return;
    await this._call({ op: "identify", blink: Boolean(blink) });
  }

  async recoverBusOff() {
    if (!this.connected) return;
    await this._call({ op: "recover" });
  }

  async sendFrame(pkt) {
    if (!this.connected || !this.streaming) throw new Error("Adapter must be open and streaming");
    await this._call({ op: "send", ...pkt });
  }

  async disconnect() {
    this.streaming = false;
    if (this.proc) {
      try {
        await this._call({ op: "disconnect" });
      } catch {}
      try {
        this.proc.stdin.write(JSON.stringify({ op: "quit" }) + "\n");
      } catch {}
      this.proc = null;
    }
    this.connected = false;
  }
}

module.exports = { CandlelightAdapter, scanCandlelightDevices };
