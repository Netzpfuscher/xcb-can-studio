"use strict";

const { EventEmitter } = require("events");
const { calculateBitTiming, dlcToLen, lenToDlc } = require("./bitTiming");
const { VirtualBus } = require("./virtualBus");

const VIRTUAL_FRAME_RATE = 2000;
const VIRTUAL_TICK_MS = 10;
const VIRTUAL_CELL_FRAMES = [
  0x5f7, 0x5f4, 0x5f2, 0x5f1, 0x5f0,
  0x5ed, 0x5ea, 0x5d9, 0x5d7, 0x5d6,
  0x5cc, 0x5cb, 0x5c9, 0x5b7, 0x5b5,
  0x5b4, 0x5ac, 0x5ad, 0x5a1, 0x5e0,
];

function setMotorolaRaw(data, start, length, raw) {
  let value = Number(raw) || 0;
  if (value < 0) value = (1 << length) + value;
  let bitPos = start;
  for (let i = 0; i < length; i++) {
    const byteIdx = Math.floor(bitPos / 8);
    const bitIdx = bitPos % 8;
    if (byteIdx < data.length) {
      const bit = (value >> (length - 1 - i)) & 1;
      if (bit) data[byteIdx] |= 1 << bitIdx;
      else data[byteIdx] &= ~(1 << bitIdx);
    }
    bitPos = bitIdx === 0 ? (byteIdx + 1) * 8 + 7 : bitPos - 1;
  }
}

function physicalRaw(value, scale, offset, signed, bits) {
  let raw = Math.round((Number(value) - Number(offset || 0)) / (Number(scale) || 1));
  if (signed) {
    const max = (1 << (bits - 1)) - 1;
    const min = -(1 << (bits - 1));
    raw = Math.max(min, Math.min(max, raw));
  } else {
    raw = Math.max(0, Math.min((1 << bits) - 1, raw));
  }
  return raw;
}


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
    this.frameRate = VIRTUAL_FRAME_RATE;
    this.tickIntervalMs = VIRTUAL_TICK_MS;
    this.emittedFrames = 0;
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
    this.frameRate = VIRTUAL_FRAME_RATE;
    this.tickIntervalMs = VIRTUAL_TICK_MS;
    this.emittedFrames = 0;
    this.streaming = true;
    this.busStatus.state = "Active";
    this.busStatus.busLoadPct = this.enableFd ? 14 : 22;
    this.emit("status", this.busStatus);

    this.timer = setInterval(() => this._emitSampleBatch(), VIRTUAL_TICK_MS);
    this.busloadTimer = setInterval(() => {
      this.busStatus.busLoadPct = Math.round((this.enableFd ? 12 : 20) + Math.sin(this.tick / 10) * 4);
      this.emit("status", this.busStatus);
    }, Math.max(200, Number(cfg.busloadIntervalMs) || 1000));

    return { nominalTiming: nomTiming, dataTiming };
  }

  _buildSampleFrames(t) {
    const speed = Math.max(0, Math.min(120, 48 + 36 * Math.sin(t * 0.18)));
    const soc = Math.max(8, Math.min(96, 58 + 4 * Math.sin(t * 0.08)));
    const current = -18 + 12 * Math.sin(t * 0.5);
    const cellV = 3.69 + 0.025 * Math.sin(t * 0.07) - current * 0.00018;
    const packV = cellV * 96;
    const torque = Math.max(-180, Math.min(220, 60 * Math.sin(t * 0.35)));
    const steering = Math.max(-180, Math.min(180, 90 * Math.sin(t * 0.22)));
    const accel = Math.max(-4, Math.min(4, 2.2 * Math.sin(t * 0.31)));
    const brake = Math.max(0, 60 * Math.max(0, -Math.sin(t * 0.31)));
    const wheel = speed * 1.01;
    const motorRpm = speed * 74.7;

    const frames = [];
    const classic = (canId, data) => frames.push({ canId, data, fdf: false, brs: false, esi: false });
    const fd = (canId, data) => frames.push({ canId, data, fdf: true, brs: true, esi: false });

    // 96-cell voltage map: 19 frames of five 12-bit cells + one single-cell frame.
    let cellIndex = 0;
    for (const cid of VIRTUAL_CELL_FRAMES) {
      const count = cid === 0x5e0 ? 1 : 5;
      const data = Buffer.alloc(8, 0);
      const starts = [7, 11, 31, 35, 55];
      for (let i = 0; i < count; i++) {
        const variation = Math.sin((cellIndex + 1) * 0.7 + t * 0.03) * 0.012;
        const raw = physicalRaw(cellV + variation, 0.001, 2.0, false, 12);
        setMotorolaRaw(data, starts[i], 12, raw);
        cellIndex++;
      }
      classic(cid, data);
    }

    // Wheel speeds and vehicle speed.
    const b289 = Buffer.alloc(8, 0);
    setMotorolaRaw(b289, 7, 16, Math.round((wheel + 0.2) * 100));
    setMotorolaRaw(b289, 23, 16, Math.round((wheel - 0.2) * 100));
    setMotorolaRaw(b289, 39, 16, Math.round((wheel + 0.1) * 100));
    setMotorolaRaw(b289, 55, 16, Math.round(speed * 100));
    classic(0x289, b289);

    const b28a = Buffer.alloc(8, 0);
    setMotorolaRaw(b28a, 7, 16, Math.round((wheel + 0.25) * 100));
    setMotorolaRaw(b28a, 23, 16, Math.round((wheel - 0.25) * 100));
    setMotorolaRaw(b28a, 39, 16, Math.round(speed * 100));
    classic(0x28a, b28a);

    // Steering, brake pressure, acceleration, torque.
    const b0a8 = Buffer.alloc(8, 0);
    setMotorolaRaw(b0a8, 23, 16, Math.round((steering + 180) * 100));
    setMotorolaRaw(b0a8, 47, 16, Math.round(-steering * 8));
    classic(0x0a8, b0a8);

    const b0ab = Buffer.alloc(8, 0);
    setMotorolaRaw(b0ab, 23, 12, Math.round((accel + 20) * 50));
    setMotorolaRaw(b0ab, 31, 8, Math.round(Math.min(255, brake * 2)));
    classic(0x0ab, b0ab);

    const b0b4 = Buffer.alloc(8, 0);
    setMotorolaRaw(b0b4, 23, 12, Math.round((accel + 20) * 50));
    setMotorolaRaw(b0b4, 27, 12, Math.round((accel + 20) * 50));
    setMotorolaRaw(b0b4, 47, 12, Math.round((steering / 45 + 20) * 50));
    setMotorolaRaw(b0b4, 51, 12, Math.round((steering / 45 + 20) * 50));
    classic(0x0b4, b0b4);

    const b075 = Buffer.alloc(8, 0);
    setMotorolaRaw(b075, 23, 12, physicalRaw(torque, 1, 0, true, 12));
    classic(0x075, b075);

    // Battery / HEVC summary.
    const b429 = Buffer.alloc(8, 0);
    b429[0] = 60;
    setMotorolaRaw(b429, 14, 7, Math.round(soc * 2));
    setMotorolaRaw(b429, 20, 2, 0);
    setMotorolaRaw(b429, 55, 8, Math.max(0, Math.min(255, Math.round(60 + torque / 3))));
    classic(0x429, b429);

    const b6c9 = Buffer.alloc(8, 0);
    setMotorolaRaw(b6c9, 7, 8, physicalRaw(23.5, 0.5, -40, false, 8));
    setMotorolaRaw(b6c9, 23, 8, physicalRaw(25.0, 0.5, -40, false, 8));
    setMotorolaRaw(b6c9, 39, 16, physicalRaw(packV, 0.1, 0, false, 16));
    classic(0x6c9, b6c9);

    // HV current + charger/DCDC-related values.
    const b61a = Buffer.alloc(6, 0);
    setMotorolaRaw(b61a, 15, 8, physicalRaw(current, -1.33, -16, true, 8));
    classic(0x61a, b61a);

    const b470 = Buffer.alloc(7, 0);
    setMotorolaRaw(b470, 23, 8, Math.max(0, Math.round(18 + torque / 20)));
    setMotorolaRaw(b470, 31, 8, 20);
    setMotorolaRaw(b470, 39, 8, Math.max(0, Math.min(255, Math.round(20 + torque / 30))));
    classic(0x470, b470);

    const b472 = Buffer.alloc(8, 0);
    setMotorolaRaw(b472, 4, 12, Math.max(0, Math.min(4095, Math.round(motorRpm))));
    classic(0x472, b472);

    // Gear direction: 1 = forward.
    const b47a = Buffer.alloc(8, 0);
    setMotorolaRaw(b47a, 31, 8, 1);
    classic(0x47a, b47a);

    // Meter / parking brake / 12 V / HVAC.
    const b451 = Buffer.alloc(8, 0);
    setMotorolaRaw(b451, 39, 2, 1); // released while driving
    classic(0x451, b451);

    const b453 = Buffer.alloc(8, 0);
    setMotorolaRaw(b453, 31, 8, physicalRaw(13.4, 0.1, 0, false, 8));
    classic(0x453, b453);

    const b5c2 = Buffer.alloc(8, 0);
    setMotorolaRaw(b5c2, 7, 8, physicalRaw(22.5, 0.5, 0, false, 8));
    setMotorolaRaw(b5c2, 15, 8, physicalRaw(22.5, 0.5, 0, false, 8));
    setMotorolaRaw(b5c2, 23, 8, 0x20); // front airflow
    setMotorolaRaw(b5c2, 27, 4, 8);
    setMotorolaRaw(b5c2, 31, 4, 6);
    setMotorolaRaw(b5c2, 47, 8, physicalRaw(22.0, 0.5, 0, false, 8));
    setMotorolaRaw(b5c2, 63, 8, physicalRaw(24.0, 0.5, -40, false, 8));
    classic(0x5c2, b5c2);

    const b5dc = Buffer.alloc(8, 0);
    for (let i = 0; i < 8; i++) b5dc[i] = physicalRaw(23.5 + i * 0.1, 0.5, -40, false, 8);
    classic(0x5dc, b5dc);

    const b611 = Buffer.alloc(8, 0);
    setMotorolaRaw(b611, 7, 2, 1);
    setMotorolaRaw(b611, 15, 2, 1);
    classic(0x611, b611);

    // PTC / compressor power (0x43E).
    const b43e = Buffer.alloc(8, 0);
    setMotorolaRaw(b43e, 15, 7, physicalRaw(800, 50, 0, false, 7));
    setMotorolaRaw(b43e, 21, 6, physicalRaw(1000, 250, 0, false, 6));
    classic(0x43e, b43e);

    // CAN-FD example frame at 50 Hz.
    if (this.enableFd) {
      const fdBuf = Buffer.alloc(64, 0);
      fdBuf[0] = this.tick & 0xff;
      fdBuf.writeUInt16BE(Math.round(packV * 100), 2);
      fdBuf.writeUInt16BE(Math.round(speed * 100), 4);
      for (let i = 0; i < 16; i++) {
        fdBuf.writeUInt16BE(physicalRaw(cellV + i * 0.001, 0.001, 2, false, 12), 8 + i * 2);
      }
      fd(0x700, fdBuf);
    }

    return frames;
  }

  _emitSampleBatch() {
    if (!this.streaming) return;
    this.tick++;
    const now = Date.now();
    const t = (now - this.startTimeMs) / 1000;
    const epochSec = now / 1000;
    const frames = this._buildSampleFrames(t);
    // Catch up against a 2000 frame/s clock instead of relying on exact
    // setInterval delivery. This keeps the virtual bus close to the original
    // capture rate even when the event loop is slightly late.
    const targetFrames = Math.floor(((now - this.startTimeMs) / 1000) * VIRTUAL_FRAME_RATE);
    const count = Math.max(0, Math.min(100, targetFrames - this.emittedFrames));
    for (let i = 0; i < count; i++) {
      const spec = frames[(this.emittedFrames + i) % frames.length];
      if (!spec) continue;
      const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data);
      this.emit("frame", {
        t,
        epochSec,
        canId: spec.canId,
        ext: false,
        rtr: false,
        fdf: Boolean(spec.fdf),
        brs: Boolean(spec.brs),
        esi: Boolean(spec.esi),
        dlc: data.length > 8 ? 15 : data.length,
        len: data.length,
        dataHex: data.toString("hex").toUpperCase(),
      });
    }
    this.emittedFrames += count;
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
