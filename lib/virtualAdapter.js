"use strict";

const { EventEmitter } = require("events");
const { calculateBitTiming, dlcToLen, lenToDlc } = require("./bitTiming");
const { VirtualBus } = require("./virtualBus");

class VirtualAdapter extends EventEmitter {
  constructor() {
    super();
    this.transport = "virtual";
    this.connected = false;
    this.streaming = false;
    this.timer = null;
    this.busloadTimer = null;
    this.startTimeMs = Date.now();
    this.tick = 0;
    this.enableFd = true;
    this.mode = "normal";
    this.virtualBus = new VirtualBus((frame) => this.emit("frame", frame));
    this.busStatus = {
      state: "Stopped",
      busLoadPct: 0,
      rxErr: 0,
      txErr: 0,
      lastError: "",
    };
    this.info = {
      transport: "Virtual CANable 2.5 Simulator",
      firmwareType: "CANable 2.5 ElmüSoft (Simulated)",
      board: "Virtual STM32G431 CAN-FD",
      mcu: "STM32G431xx",
      devId: "0x468",
      firmwareVersion: "2026-12-03",
      slcanVersion: "106",
      halVersion: "1.2.4",
      clockMhz: 160,
      channels: 1,
      quartz: true,
      usbHighSpeed: false,
      serial: "VIRT-XCB-0001",
      boot0Enabled: false,
      supportsFd: true,
      supportsTermination: true,
      limits: {
        nominal: { brp_min: 1, brp_max: 512, seg1_min: 1, seg1_max: 256, seg2_min: 1, seg2_max: 128, sjw_max: 128 },
        data: { brp_min: 1, brp_max: 32, seg1_min: 1, seg1_max: 32, seg2_min: 1, seg2_max: 16, sjw_max: 16 },
      },
    };
  }

  async connect() {
    this.connected = true;
    return this.info;
  }

  async configureAndStart(cfg) {
    if (!this.connected) throw new Error("Virtual adapter not connected");
    await this.stop();

    const nomTiming = calculateBitTiming(160_000_000, Number(cfg.nominalBitrate) || 500000, Number(cfg.nominalSamplePct) || 75, this.info.limits.nominal);
    const dataTiming = cfg.enableFd
      ? calculateBitTiming(160_000_000, Number(cfg.dataBitrate) || 2000000, Number(cfg.dataSamplePct) || 75, this.info.limits.data)
      : null;

    this.enableFd = Boolean(cfg.enableFd);
    this.mode = cfg.mode || "normal";
    this.startTimeMs = Date.now();
    this.tick = 0;
    this.streaming = true;
    this.busStatus.state = "Active";
    this.busStatus.busLoadPct = this.enableFd ? 14 : 22;
    this.emit("status", this.busStatus);

    this.timer = setInterval(() => this._emitSampleBatch(), 50);
    this.busloadTimer = setInterval(() => {
      this.busStatus.busLoadPct = Math.round((this.enableFd ? 12 : 20) + Math.sin(this.tick / 10) * 4);
      this.emit("status", this.busStatus);
    }, Math.max(200, Number(cfg.busloadIntervalMs) || 1000));

    return { nominalTiming: nomTiming, dataTiming };
  }

  _emitSampleBatch() {
    if (!this.streaming) return;
    this.tick++;
    const now = Date.now();
    const t = (now - this.startTimeMs) / 1000;
    const epochSec = now / 1000;

    // 1. Classic CAN: Speed 0x28A (0..65 km/h wave)
    const speedRaw = Math.round((32 + 30 * Math.sin(t * 0.4)) * 100);
    const b28a = Buffer.alloc(8, 0);
    b28a.writeUInt16BE(speedRaw, 0);
    b28a.writeUInt16BE(speedRaw, 2);
    b28a.writeUInt16BE(speedRaw, 4);
    b28a[6] = this.tick & 0x0f;
    this.emit("frame", {
      t, epochSec, canId: 0x28a, ext: false, rtr: false, fdf: false, brs: false, esi: false,
      dlc: 8, len: 8, dataHex: b28a.toString("hex").toUpperCase(),
    });

    // 2. Classic CAN: SoC 0x429 + Pack Voltage 0x6C9 (every 200ms)
    if (this.tick % 4 === 0) {
      const soc = Math.max(10, Math.min(95, Math.round(45 + 5 * Math.sin(t * 0.15))));
      const b429 = Buffer.from([0x3c, soc * 2, 0x00, 0x00, 0x00, 0xc0, 0x64, 0x00]);
      this.emit("frame", {
        t, epochSec, canId: 0x429, ext: false, rtr: false, fdf: false, brs: false, esi: false,
        dlc: 8, len: 8, dataHex: b429.toString("hex").toUpperCase(),
      });

      const packV = Math.round((356.0 + 4.5 * Math.cos(t * 0.2)) * 10);
      const b6c9 = Buffer.from([0x67, 0x0f, 0x69, 0x0e, (packV >> 8) & 0xff, packV & 0xff, 0x00, 0x00]);
      this.emit("frame", {
        t, epochSec, canId: 0x6c9, ext: false, rtr: false, fdf: false, brs: false, esi: false,
        dlc: 8, len: 8, dataHex: b6c9.toString("hex").toUpperCase(),
      });
    }

    // 3. CAN-FD 64-byte frame (if CAN-FD enabled)
    if (this.enableFd && this.tick % 5 === 0) {
      const fdBuf = Buffer.alloc(64, 0);
      fdBuf[0] = this.tick & 0xff;
      fdBuf.writeUInt16BE(speedRaw, 2);
      fdBuf.writeUInt16BE(Math.round(3558 + 30 * Math.sin(t)), 4);
      for (let i = 0; i < 16; i++) {
        fdBuf.writeUInt16BE(1702 + ((this.tick + i) % 8), 8 + i * 2);
      }
      this.emit("frame", {
        t, epochSec, canId: 0x700, ext: false, rtr: false, fdf: true, brs: true, esi: false,
        dlc: 15, len: 64, dataHex: fdBuf.toString("hex").toUpperCase(),
      });
    }
  }

  async sendFrame(pkt) {
    if (!this.connected || !this.streaming) throw new Error("Virtual adapter must be streaming");
    if (this.mode === "silent") throw new Error("Cannot transmit in silent mode");
    if (pkt.fdf && !this.enableFd) throw new Error("CAN-FD frame requires CAN-FD data bitrate to be enabled");

    const raw = Buffer.from(pkt.dataHex || "", "hex");
    const dlc = pkt.rtr ? Math.min(8, pkt.dlc ?? raw.length) : lenToDlc(raw.length);
    const paddedLen = pkt.rtr ? 0 : dlcToLen(dlc);
    const padded = Buffer.alloc(paddedLen, 0);
    raw.copy(padded, 0, 0, Math.min(raw.length, paddedLen));
    const now = Date.now();
    const frame = {
      t: (now - this.startTimeMs) / 1000,
      epochSec: now / 1000,
      canId: Number(pkt.canId),
      ext: Boolean(pkt.ext),
      rtr: Boolean(pkt.rtr),
      fdf: Boolean(pkt.fdf),
      brs: Boolean(pkt.brs),
      esi: false,
      dlc,
      len: paddedLen,
      dataHex: padded.toString("hex").toUpperCase(),
    };

    // Deliver host transmissions to the emulated ECUs without echoing them
    // onto the host RX stream (unless the bus mode is a loopback mode).
    this.virtualBus.publishFromHost(frame);

    if (this.mode === "internal_loopback" || this.mode === "external_loopback") {
      this.emit("frame", frame);
    }
  }

  async identify(blink) {
    this.emit("log", { level: "debug", message: `Virtual LED Identify: ${blink ? "ON" : "OFF"}` });
  }

  async setTermination(enable) {
    this.emit("log", { level: "debug", message: `Virtual 120 Ohm Termination: ${enable ? "ON" : "OFF"}` });
  }

  async stop() {
    this.streaming = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.busloadTimer) {
      clearInterval(this.busloadTimer);
      this.busloadTimer = null;
    }
    this.busStatus.state = "Stopped";
    this.busStatus.busLoadPct = 0;
    this.emit("status", this.busStatus);
  }

  async disconnect() {
    await this.stop();
    this.connected = false;
  }
}

module.exports = { VirtualAdapter };
