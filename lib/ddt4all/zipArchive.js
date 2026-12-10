"use strict";

/**
 * Minimal, dependency-free ZIP reader used to serve the DDT4all `ecu.zip`
 * database without extracting its ~2.7 GB of content to disk.
 *
 * Supports STORED and DEFLATE entries, ZIP64 end-of-central-directory and
 * ZIP64 extra fields, which is everything produced by 7-Zip / Info-ZIP for
 * the DDT4all `ecu.zip` package.
 */

const fs = require("fs");
const zlib = require("zlib");

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;

function readU64(buf, offset) {
  return Number(buf.readBigUInt64LE(offset));
}

class ZipArchive {
  constructor(filePath) {
    this.path = filePath;
    this.fd = null;
    this.size = 0;
    this.entries = null;
    this.lowerCaseIndex = null;
  }

  _open() {
    if (this.fd !== null) return;
    this.fd = fs.openSync(this.path, "r");
    this.size = fs.fstatSync(this.fd).size;
  }

  _readAt(position, length) {
    this._open();
    if (position < 0 || length < 0 || position + length > this.size) {
      throw new Error(`ZIP read out of bounds at ${position} + ${length}`);
    }
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(this.fd, buf, read, length - read, position + read);
      if (n <= 0) throw new Error("Unexpected end of ZIP file");
      read += n;
    }
    return buf;
  }

  _findEocd() {
    this._open();
    const maxTail = Math.min(this.size, 0xffff + 22 + 20);
    const tailStart = this.size - maxTail;
    const tail = this._readAt(tailStart, maxTail);
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) {
        return { offset: tailStart + i, eocd: tail.subarray(i, i + 22) };
      }
    }
    throw new Error("Not a ZIP archive: end-of-central-directory signature not found");
  }

  _readCentralDirectoryInfo() {
    const { offset: eocdOffset, eocd } = this._findEocd();
    let totalEntries = eocd.readUInt16LE(10);
    let cdSize = eocd.readUInt32LE(12);
    let cdOffset = eocd.readUInt32LE(16);

    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocdOffset < 20) throw new Error("Invalid ZIP64 locator position");
      const locator = this._readAt(eocdOffset - 20, 20);
      if (locator.readUInt32LE(0) !== SIG_ZIP64_LOCATOR) {
        throw new Error("ZIP64 locator signature not found");
      }
      const zip64Offset = readU64(locator, 8);
      const zip64 = this._readAt(zip64Offset, 56);
      if (zip64.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
        throw new Error("ZIP64 end-of-central-directory signature not found");
      }
      totalEntries = readU64(zip64, 32);
      cdSize = readU64(zip64, 40);
      cdOffset = readU64(zip64, 48);
    }

    return { totalEntries, cdSize, cdOffset };
  }

  _ensureIndex() {
    if (this.entries) return;
    const { totalEntries, cdSize, cdOffset } = this._readCentralDirectoryInfo();
    const cd = this._readAt(cdOffset, cdSize);
    const entries = new Map();
    const lowerCaseIndex = new Map();
    let pos = 0;

    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== SIG_CENTRAL) {
        throw new Error(`Invalid ZIP central directory entry #${i}`);
      }
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const crc32 = cd.readUInt32LE(pos + 16);
      let compSize = cd.readUInt32LE(pos + 20);
      let uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      let localOffset = cd.readUInt32LE(pos + 42);
      const nameStart = pos + 46;
      const name = cd.subarray(nameStart, nameStart + nameLen).toString("utf8").replace(/\\/g, "/");

      const extraStart = nameStart + nameLen;
      const extraEnd = extraStart + extraLen;
      if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
        let ep = extraStart;
        while (ep + 4 <= extraEnd) {
          const id = cd.readUInt16LE(ep);
          const len = cd.readUInt16LE(ep + 2);
          const dataStart = ep + 4;
          if (id === 0x0001) {
            let dp = dataStart;
            if (uncompSize === 0xffffffff && dp + 8 <= dataStart + len) {
              uncompSize = readU64(cd, dp);
              dp += 8;
            }
            if (compSize === 0xffffffff && dp + 8 <= dataStart + len) {
              compSize = readU64(cd, dp);
              dp += 8;
            }
            if (localOffset === 0xffffffff && dp + 8 <= dataStart + len) {
              localOffset = readU64(cd, dp);
              dp += 8;
            }
            break;
          }
          ep = dataStart + len;
        }
      }

      const entry = {
        name,
        flags,
        method,
        crc32,
        compSize,
        uncompSize,
        localOffset,
      };
      entries.set(name, entry);
      const lower = name.toLowerCase();
      if (!lowerCaseIndex.has(lower)) lowerCaseIndex.set(lower, name);

      pos = extraEnd + commentLen;
    }

    this.entries = entries;
    this.lowerCaseIndex = lowerCaseIndex;
  }

  list() {
    this._ensureIndex();
    return Array.from(this.entries.keys());
  }

  has(name) {
    this._ensureIndex();
    return this.entries.has(name) || this.lowerCaseIndex.has(String(name).toLowerCase());
  }

  getInfo(name) {
    this._ensureIndex();
    const key = this.entries.has(name) ? name : this.lowerCaseIndex.get(String(name).toLowerCase());
    return key ? this.entries.get(key) : null;
  }

  read(name) {
    const entry = this.getInfo(name);
    if (!entry) return null;
    if (entry.flags & 0x0001) throw new Error(`Encrypted ZIP entries are not supported: ${entry.name}`);

    const local = this._readAt(entry.localOffset, 30);
    if (local.readUInt32LE(0) !== SIG_LOCAL) {
      throw new Error(`Invalid local ZIP header for ${entry.name}`);
    }
    const nameLen = local.readUInt16LE(26);
    const extraLen = local.readUInt16LE(28);
    const dataOffset = entry.localOffset + 30 + nameLen + extraLen;
    const compressed = this._readAt(dataOffset, entry.compSize);

    let data;
    if (entry.method === 0) {
      data = Buffer.from(compressed);
    } else if (entry.method === 8) {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(entry.uncompSize, 1) + 1024 });
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    if (entry.uncompSize >= 0 && data.length !== entry.uncompSize) {
      throw new Error(`ZIP entry size mismatch for ${entry.name}: expected ${entry.uncompSize}, got ${data.length}`);
    }
    return data;
  }

  readText(name) {
    const data = this.read(name);
    return data === null ? null : data.toString("utf8");
  }

  /**
   * Resolve a DDT4all layout image reference (e.g. `multimedia/radio` or
   * `multimedia/radio.gif`) to the actual entry in the archive.
   */
  resolveGraphic(name) {
    const normalized = String(name || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\.\./g, "");
    const candidates = [];
    const push = (value) => {
      if (value && !candidates.includes(value)) candidates.push(value);
    };

    if (normalized.startsWith("graphics/")) {
      push(normalized);
      if (!/\.(gif|png|jpg|jpeg)$/i.test(normalized)) {
        push(`${normalized}.gif`);
        push(`${normalized}.GIF`);
      }
    } else {
      // Only ever serve entries inside graphics/ (never db.json or ECU JSON).
      push(`graphics/${normalized}`);
      if (!/\.(gif|png|jpg|jpeg)$/i.test(normalized)) {
        push(`graphics/${normalized}.gif`);
        push(`graphics/${normalized}.GIF`);
      }
    }

    for (const candidate of candidates) {
      const entry = this.getInfo(candidate);
      if (entry) return entry.name;
    }
    return null;
  }

  close() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {}
      this.fd = null;
    }
  }
}

module.exports = { ZipArchive };
