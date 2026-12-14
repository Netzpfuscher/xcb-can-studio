"use strict";

const fs = require("fs");
const zlib = require("zlib");
const { lenToDlc } = require("./bitTiming");

const FILE_HEADER_SIZE = 144;
const OBJ_BASE_SIZE = 16;
const OBJ_V1_SIZE = 16;
const LOG_CONTAINER = 10;
const CAN_MESSAGE = 1;
const CAN_MESSAGE2 = 86;
const CAN_FD_MESSAGE = 100;
const GLOBAL_MARKER = 96;
const TIME_ONE_NANS = 2;

function systemTimeToUnix(parts) {
  if (!parts || !parts[0]) return 0;
  const [y, mo, _dow, d, h, mi, s, ms] = parts;
  return new Date(y, mo - 1, d, h, mi, s, ms).getTime() / 1000;
}

function unixToSystemTime(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return [0, 0, 0, 0, 0, 0, 0, 0];
  const d = new Date(timestamp * 1000);
  return [d.getFullYear(), d.getMonth() + 1, d.getDay(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()];
}

function readSystemTime(buf, offset) {
  return Array.from({ length: 8 }, (_, i) => buf.readUInt16LE(offset + i * 2));
}

function writeSystemTime(buf, offset, timestamp) {
  const parts = unixToSystemTime(timestamp);
  for (let i = 0; i < 8; i++) buf.writeUInt16LE(parts[i], offset + i * 2);
}

function fileHeader({ fileSize, uncompressedSize, objectCount, startTimestamp, stopTimestamp }) {
  const buf = Buffer.alloc(FILE_HEADER_SIZE);
  buf.write("LOGG", 0, "ascii");
  buf.writeUInt32LE(FILE_HEADER_SIZE, 4);
  buf.writeUInt8(5, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt8(0, 10);
  buf.writeUInt8(0, 11);
  buf.writeUInt8(2, 12);
  buf.writeUInt8(6, 13);
  buf.writeUInt8(8, 14);
  buf.writeUInt8(1, 15);
  buf.writeBigUInt64LE(BigInt(fileSize || FILE_HEADER_SIZE), 16);
  buf.writeBigUInt64LE(BigInt(uncompressedSize || FILE_HEADER_SIZE), 24);
  buf.writeUInt32LE(objectCount || 0, 32);
  buf.writeUInt32LE(0, 36);
  writeSystemTime(buf, 40, startTimestamp);
  writeSystemTime(buf, 56, stopTimestamp);
  return buf;
}

function baseObjectHeader(type, objSize, { headerSize = OBJ_BASE_SIZE, headerVersion = 1 } = {}) {
  const buf = Buffer.alloc(OBJ_BASE_SIZE);
  buf.write("LOBJ", 0, "ascii");
  buf.writeUInt16LE(headerSize, 4);
  buf.writeUInt16LE(headerVersion, 6);
  buf.writeUInt32LE(objSize, 8);
  buf.writeUInt32LE(type, 12);
  return buf;
}

function objectHeader(type, dataLength, timestampNs) {
  const headerSize = OBJ_BASE_SIZE + OBJ_V1_SIZE;
  const objSize = headerSize + dataLength;
  const base = baseObjectHeader(type, objSize, { headerSize });
  const v1 = Buffer.alloc(OBJ_V1_SIZE);
  v1.writeUInt32LE(TIME_ONE_NANS, 0);
  v1.writeUInt16LE(0, 4);
  v1.writeUInt16LE(0, 6);
  v1.writeBigUInt64LE(BigInt(Math.max(0, Math.round(timestampNs))), 8);
  return { base, v1, objSize };
}

class BlfWriter {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.compressionLevel = Number.isFinite(Number(options.compressionLevel)) ? Number(options.compressionLevel) : 1;
    this.maxContainerSize = Math.max(1024, Number(options.maxContainerSize) || 128 * 1024);
    this.startTimestamp = Number.isFinite(Number(options.startTimestampSec)) ? Number(options.startTimestampSec) : null;
    this.stopTimestamp = this.startTimestamp;
    this.fd = fs.openSync(filePath, "w+");
    this.filePosition = FILE_HEADER_SIZE;
    this.uncompressedSize = FILE_HEADER_SIZE;
    this.objectCount = 0;
    this.buffer = [];
    this.bufferSize = 0;
    this.bytesWritten = FILE_HEADER_SIZE;
    fs.writeSync(this.fd, Buffer.alloc(FILE_HEADER_SIZE), 0, FILE_HEADER_SIZE, 0);
  }

  _write(buf) {
    if (!buf || !buf.length) return;
    fs.writeSync(this.fd, buf, 0, buf.length, this.filePosition);
    this.filePosition += buf.length;
    this.bytesWritten = this.filePosition;
  }

  _addObject(type, data, timestampSec) {
    const ts = Number.isFinite(Number(timestampSec)) ? Number(timestampSec) : Date.now() / 1000;
    if (this.startTimestamp === null) this.startTimestamp = ts;
    this.stopTimestamp = Math.max(this.stopTimestamp ?? ts, ts);
    const relNs = Math.max(0, (ts - this.startTimestamp) * 1e9);
    const { base, v1, objSize } = objectHeader(type, data.length, relNs);
    const padding = Buffer.alloc(objSize % 4);
    this.buffer.push(base, v1, data, padding);
    this.bufferSize += objSize + padding.length;
    this.bytesWritten = this.filePosition + this.bufferSize;
    this.objectCount++;
    if (this.bufferSize >= this.maxContainerSize) this._flush();
  }

  _flush() {
    if (!this.buffer.length) return;
    const raw = Buffer.concat(this.buffer);
    const compress = this.compressionLevel > 0;
    const payload = compress ? zlib.deflateSync(raw, { level: this.compressionLevel }) : raw;
    const method = compress ? 2 : 0;
    const containerHeader = Buffer.alloc(16);
    containerHeader.writeUInt16LE(method, 0);
    containerHeader.writeUInt32LE(raw.length, 8);
    const objSize = OBJ_BASE_SIZE + 16 + payload.length;
    const base = baseObjectHeader(LOG_CONTAINER, objSize, { headerSize: OBJ_BASE_SIZE });
    const padding = Buffer.alloc(objSize % 4);
    this._write(Buffer.concat([base, containerHeader, payload, padding]));
    this.uncompressedSize += OBJ_BASE_SIZE + 16 + raw.length;
    this.buffer = [];
    this.bufferSize = 0;
    this.bytesWritten = this.filePosition;
  }

  writeFrame(frame, timestampSec) {
    if (!frame) return;
    const ts = Number.isFinite(Number(timestampSec))
      ? Number(timestampSec)
      : Number.isFinite(Number(frame.epochSec))
      ? Number(frame.epochSec)
      : Date.now() / 1000;
    const raw = Buffer.from(String(frame.dataHex || "").replace(/[^0-9a-fA-F]/g, ""), "hex");
    const ext = Boolean(frame.ext) || Number(frame.canId) > 0x7ff;
    const canId = (Number(frame.canId) || 0) | (ext ? 0x80000000 : 0);
    const channel = 1;
    if (frame.fdf) {
      const flags = frame.rtr ? 0x80 : 0;
      const fdFlags = 1 | (frame.brs ? 2 : 0) | (frame.esi ? 4 : 0);
      const data = Buffer.alloc(64);
      raw.copy(data, 0, 0, Math.min(raw.length, 64));
      const payload = Buffer.alloc(84);
      payload.writeUInt16LE(channel, 0);
      payload.writeUInt8(flags, 2);
      payload.writeUInt8(lenToDlc(raw.length), 3);
      payload.writeUInt32LE(canId >>> 0, 4);
      payload.writeUInt8(fdFlags, 13);
      payload.writeUInt8(Math.min(64, raw.length), 14);
      data.copy(payload, 20);
      this._addObject(CAN_FD_MESSAGE, payload, ts);
    } else {
      const flags = frame.rtr ? 0x80 : 0;
      const dlc = frame.rtr ? Number(frame.dlc) || 0 : Math.min(8, raw.length);
      const data = Buffer.alloc(8);
      raw.copy(data, 0, 0, Math.min(raw.length, 8));
      const payload = Buffer.alloc(16);
      payload.writeUInt16LE(channel, 0);
      payload.writeUInt8(flags, 2);
      payload.writeUInt8(dlc, 3);
      payload.writeUInt32LE(canId >>> 0, 4);
      data.copy(payload, 8);
      this._addObject(CAN_MESSAGE, payload, ts);
    }
  }

  writeMarker(label, timestampSec) {
    const text = String(label || "Marker").replace(/[\r\n]+/g, " ").trim();
    const group = Buffer.from("XCB CAN Studio", "utf8");
    const marker = Buffer.from("MARKER", "utf8");
    const description = Buffer.from(text, "utf8");
    const header = Buffer.alloc(40);
    header.writeUInt32LE(0, 0);
    header.writeUInt32LE(0xffffff, 4);
    header.writeUInt32LE(0xff3300, 8);
    header.writeUInt8(0, 15);
    header.writeUInt32LE(group.length, 16);
    header.writeUInt32LE(marker.length, 20);
    header.writeUInt32LE(description.length, 24);
    this._addObject(GLOBAL_MARKER, Buffer.concat([header, group, marker, description]), timestampSec);
  }

  stop() {
    if (this.fd === null) return;
    try {
      this._flush();
      const header = fileHeader({
        fileSize: this.filePosition,
        uncompressedSize: this.uncompressedSize,
        objectCount: this.objectCount,
        startTimestamp: this.startTimestamp,
        stopTimestamp: this.stopTimestamp,
      });
      fs.writeSync(this.fd, header, 0, header.length, 0);
    } finally {
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
  }

  getStatus() {
    return {
      filePath: this.filePath,
      fileSize: this.bytesWritten,
      frameCount: this.objectCount,
      bytesWritten: this.bytesWritten,
    };
  }
}

function parseBlfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < FILE_HEADER_SIZE || buffer.toString("ascii", 0, 4) !== "LOGG") {
    throw new Error("Not a BLF file (missing LOGG header)");
  }
  const headerSize = buffer.readUInt32LE(4) || FILE_HEADER_SIZE;
  const startTimestamp = systemTimeToUnix(readSystemTime(buffer, 40));
  const frames = [];
  const markers = [];
  let markerIndex = 0;

  const parseObject = (payload, headerVersion, timestamp) => {
    const type = payload.type;
    const data = payload.data;
    if (type === CAN_MESSAGE || type === CAN_MESSAGE2) {
      if (data.length < 16) return;
      const channel = data.readUInt16LE(0);
      const flags = data.readUInt8(2);
      const dlc = Math.min(8, data.readUInt8(3));
      const canIdRaw = data.readUInt32LE(4);
      const canId = canIdRaw & 0x1fffffff;
      frames.push({
        t: timestamp,
        ch: channel,
        canId,
        ext: Boolean(canIdRaw & 0x80000000) || canId > 0x7ff,
        rtr: Boolean(flags & 0x80),
        fdf: false,
        brs: false,
        esi: false,
        dlc,
        dataHex: data.subarray(8, 8 + dlc).toString("hex").toUpperCase(),
      });
    } else if (type === CAN_FD_MESSAGE) {
      if (data.length < 84) return;
      const channel = data.readUInt16LE(0);
      const flags = data.readUInt8(2);
      const canIdRaw = data.readUInt32LE(4);
      const fdFlags = data.readUInt8(13);
      const validBytes = Math.min(64, data.readUInt8(14));
      frames.push({
        t: timestamp,
        ch: channel,
        canId: canIdRaw & 0x1fffffff,
        ext: Boolean(canIdRaw & 0x80000000) || (canIdRaw & 0x1fffffff) > 0x7ff,
        rtr: Boolean(flags & 0x80),
        fdf: Boolean(fdFlags & 1),
        brs: Boolean(fdFlags & 2),
        esi: Boolean(fdFlags & 4),
        dlc: validBytes,
        dataHex: data.subarray(20, 20 + validBytes).toString("hex").toUpperCase(),
      });
    } else if (type === GLOBAL_MARKER) {
      if (data.length < 40) return;
      const groupLen = data.readUInt32LE(16);
      const markerLen = data.readUInt32LE(20);
      const descLen = data.readUInt32LE(24);
      const start = 40;
      const group = data.subarray(start, start + groupLen).toString("utf8");
      const marker = data.subarray(start + groupLen, start + groupLen + markerLen).toString("utf8");
      const desc = data.subarray(start + groupLen + markerLen, start + groupLen + markerLen + descLen).toString("utf8");
      markerIndex++;
      markers.push({ t: timestamp, index: markerIndex, label: desc || group || marker || "Marker" });
    }
  };

  const parseContainer = (raw) => {
    let pos = 0;
    while (pos + OBJ_BASE_SIZE <= raw.length) {
      if (raw.toString("ascii", pos, pos + 4) !== "LOBJ") {
        const next = raw.indexOf(Buffer.from("LOBJ", "ascii"), pos);
        if (next < 0) break;
        pos = next;
      }
      const headerSize = raw.readUInt16LE(pos + 4);
      const headerVersion = raw.readUInt16LE(pos + 6);
      const objSize = raw.readUInt32LE(pos + 8);
      const objType = raw.readUInt32LE(pos + 12);
      if (objSize < OBJ_BASE_SIZE || pos + objSize > raw.length) break;
      const flags = raw.readUInt32LE(pos + OBJ_BASE_SIZE);
      const timestampNs = Number(raw.readBigUInt64LE(pos + OBJ_BASE_SIZE + 8));
      const factor = flags === 1 ? 1e-5 : 1e-9;
      const timestamp = startTimestamp + timestampNs * factor;
      parseObject({ type: objType, data: raw.subarray(pos + headerSize, pos + objSize) }, headerVersion, timestamp);
      pos = pos + objSize + (objSize % 4);
    }
  };

  let pos = headerSize;
  while (pos + OBJ_BASE_SIZE <= buffer.length) {
    if (buffer.toString("ascii", pos, pos + 4) !== "LOBJ") {
      const next = buffer.indexOf(Buffer.from("LOBJ", "ascii"), pos);
      if (next < 0) break;
      pos = next;
      continue;
    }
    const headerSize2 = buffer.readUInt16LE(pos + 4);
    const objSize = buffer.readUInt32LE(pos + 8);
    const objType = buffer.readUInt32LE(pos + 12);
    if (objSize < OBJ_BASE_SIZE || pos + objSize > buffer.length) break;
    if (objType === LOG_CONTAINER) {
      const data = buffer.subarray(pos + headerSize2, pos + objSize);
      if (data.length >= 16) {
        const method = data.readUInt16LE(0);
        const body = data.subarray(16);
        if (method === 0) parseContainer(body);
        else if (method === 2) {
          try { parseContainer(zlib.inflateSync(body)); } catch {}
        }
      }
    } else {
      const headerVersion = buffer.readUInt16LE(pos + 6);
      const flags = buffer.readUInt32LE(pos + OBJ_BASE_SIZE);
      const timestampNs = Number(buffer.readBigUInt64LE(pos + OBJ_BASE_SIZE + 8));
      const factor = flags === 1 ? 1e-5 : 1e-9;
      parseObject({ type: objType, data: buffer.subarray(pos + headerSize2, pos + objSize) }, headerVersion, startTimestamp + timestampNs * factor);
    }
    pos = pos + objSize + (objSize % 4);
  }

  frames.sort((a, b) => a.t - b.t);
  markers.sort((a, b) => a.t - b.t);
  if (frames.length) {
    const t0 = frames[0].t;
    for (const fr of frames) fr.t -= t0;
    for (const mk of markers) mk.t -= t0;
  }
  return {
    frames,
    markers,
    startTimestamp,
    endTimestamp: frames.length ? frames[frames.length - 1].t : 0,
    objectCount: frames.length + markers.length,
  };
}

module.exports = { BlfWriter, parseBlfBuffer, FILE_HEADER_SIZE };
