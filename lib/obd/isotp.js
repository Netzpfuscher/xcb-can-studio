"use strict";

const { EventEmitter } = require("events");
const { dlcToLen, lenToDlc } = require("../bitTiming");

const PCI_TYPE = {
  SF: 0x0,
  FF: 0x1,
  CF: 0x2,
  FC: 0x3,
};

const FC_STATUS = {
  CTS: 0x0,
  WAIT: 0x1,
  OVERFLOW: 0x2,
};

function padFrameBytes(bytes, fdf, padByte = 0xaa, fixedLen = null) {
  const minLen = fixedLen !== null ? fixedLen : fdf ? dlcToLen(lenToDlc(Math.max(8, bytes.length))) : 8;
  if (padByte === null || padByte === undefined) {
    // Even without padding on Classic CAN, CAN-FD requires valid DLC lengths > 8
    if (!fdf || bytes.length <= 8) return bytes;
    const fdLen = dlcToLen(lenToDlc(bytes.length));
    const out = Buffer.alloc(fdLen, 0x00);
    bytes.copy(out);
    return out;
  }
  const targetLen = Math.max(bytes.length, minLen);
  const finalLen = fdf ? dlcToLen(lenToDlc(targetLen)) : Math.max(8, targetLen);
  const out = Buffer.alloc(finalLen, padByte);
  bytes.copy(out);
  return out;
}

function stMinToMs(stMinByte) {
  if (stMinByte <= 0x7f) return stMinByte;
  if (stMinByte >= 0xf1 && stMinByte <= 0xf9) return (stMinByte - 0xf0) * 0.1;
  return 127;
}

function encodeNormalFixedId(targetAddr, sourceAddr, isFunctional = false) {
  const pduFormat = isFunctional ? 0xdb : 0xda;
  return (0x18 << 24) | (pduFormat << 16) | ((targetAddr & 0xff) << 8) | (sourceAddr & 0xff);
}

class IsoTpTransport extends EventEmitter {
  /**
   * @param {Object} transportAdapter - Object with sendFrame({ canId, ext, rtr, fdf, brs, dataHex }) and EventEmitter 'frame'
   * @param {Object} [defaults]
   */
  constructor(transportAdapter, defaults = {}) {
    super();
    this.adapter = transportAdapter;
    this.defaults = {
      fdf: false,
      brs: false,
      txDl: 8, // 8 for Classic CAN, up to 64 for CAN-FD
      padByte: 0xaa,
      stMin: 0x00, // 0 ms default FC STmin
      blockSize: 0x00, // 0 = unlimited
      nAsMs: 1000,
      nBsMs: 1000,
      nCrMs: 1000,
      maxRxBytes: 65536,
      extAddress: null, // Optional 1-byte extended addressing N_TA
      promiscuous: false, // When false, ignore CAN IDs with no active listener/session/watchId
      watchIds: null, // Optional array/Set of CAN IDs to always reassemble (e.g. ECU RX IDs)
      ...defaults,
    };

    // Active RX reassembly sessions keyed by `${rxId}:${extFlag}:${extAddr}`
    this.rxSessions = new Map();
    // Active TX wait-for-FC resolvers keyed by `${rxId}:${extFlag}`
    this.txFcWaiters = new Map();
    // Single-PDU / Functional waiters
    this.pduListeners = new Set();
    // Dynamic rxId -> txId mapping learned from active requests
    this.activePairs = new Map();
    this.watchIds = new Set(Array.isArray(defaults.watchIds) ? defaults.watchIds : []);

    this._onAdapterFrame = (fr) => this._handleIncomingFrame(fr);
    if (this.adapter && typeof this.adapter.on === "function") {
      this.adapter.on("frame", this._onAdapterFrame);
    }
  }

  destroy() {
    if (this.adapter && typeof this.adapter.off === "function") {
      this.adapter.off("frame", this._onAdapterFrame);
    }
    for (const s of this.rxSessions.values()) {
      clearTimeout(s.timer);
    }
    this.rxSessions.clear();
    for (const w of this.txFcWaiters.values()) {
      clearTimeout(w.timer);
      w.reject(new Error("ISO-TP transport destroyed"));
    }
    this.txFcWaiters.clear();
  }

  async _sendRawCan(canId, rawBytes, opts) {
    const fdf = Boolean(opts.fdf);
    const brs = fdf && Boolean(opts.brs);
    const ext = opts.ext !== undefined ? Boolean(opts.ext) : canId > 0x7ff;
    const padded = padFrameBytes(rawBytes, fdf, opts.padByte);
    await this.adapter.sendFrame({
      canId,
      ext,
      rtr: false,
      fdf,
      brs,
      dlc: lenToDlc(padded.length),
      dataHex: padded.toString("hex").toUpperCase(),
    });
  }

  /**
   * Transmit an ISO-TP PDU (up to multi-MB if needed) over Classic CAN or CAN-FD.
   */
  async sendPdu(txId, rxId, pdu, userOpts = {}) {
    const opts = { ...this.defaults, ...userOpts };
    const payload = Buffer.isBuffer(pdu) ? pdu : Buffer.from(pdu);
    if (payload.length === 0) throw new Error("Cannot send empty ISO-TP PDU");

    const fdf = Boolean(opts.fdf);
    const txDl = fdf ? Math.min(64, Math.max(8, dlcToLen(lenToDlc(opts.txDl || 64)))) : 8;
    const extPrefix = opts.extAddress !== null && opts.extAddress !== undefined ? Buffer.from([opts.extAddress & 0xff]) : Buffer.alloc(0);
    const effDl = txDl - extPrefix.length;

    // 1. Single Frame check (4-bit SF_DL only holds 1..7; >= 8 requires FD 2-byte SF [0x00, len])
    const maxClassicSf = 7 - extPrefix.length;
    const maxFdSf = effDl - 2; // up to 62 on 64B CAN-FD
    if (payload.length <= maxClassicSf) {
      const pci = Buffer.from([payload.length & 0x0f]);
      const frame = Buffer.concat([extPrefix, pci, payload]);
      await this._sendRawCan(txId, frame, opts);
      return;
    }

    if (fdf && txDl > 8 && payload.length <= maxFdSf) {
      const pci = Buffer.from([0x00, payload.length & 0xff]);
      const frame = Buffer.concat([extPrefix, pci, payload]);
      await this._sendRawCan(txId, frame, opts);
      return;
    }

    // 2. Multi-Frame: First Frame + Flow Control + Consecutive Frames
    if (rxId === null || rxId === undefined) {
      throw new Error("Multi-frame ISO-TP transmission requires a physical rxId for Flow Control");
    }
    this.activePairs.set(rxId, txId);

    let ffHeader;
    if (payload.length <= 4095) {
      ffHeader = Buffer.from([0x10 | ((payload.length >> 8) & 0x0f), payload.length & 0xff]);
    } else {
      ffHeader = Buffer.alloc(6);
      ffHeader[0] = 0x10;
      ffHeader[1] = 0x00;
      ffHeader.writeUInt32BE(payload.length, 2);
    }

    const firstChunkCap = effDl - ffHeader.length;
    const firstChunk = payload.subarray(0, firstChunkCap);
    let offset = firstChunk.length;
    let sn = 1;

    // Register FC waiter BEFORE sending FF to avoid race condition
    const fcKey = this._fcKey(rxId, opts);
    let fcWaitCount = 0;

    const waitForFc = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.txFcWaiters.delete(fcKey);
          reject(new Error(`ISO-TP N_Bs timeout waiting for Flow Control on 0x${rxId.toString(16).toUpperCase()}`));
        }, opts.nBsMs);
        this.txFcWaiters.set(fcKey, {
          resolve: (fc) => {
            clearTimeout(timer);
            resolve(fc);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
          timer,
        });
      });

    let fcPromise = waitForFc();
    await this._sendRawCan(txId, Buffer.concat([extPrefix, ffHeader, firstChunk]), opts);

    while (offset < payload.length) {
      let fc = await fcPromise;
      while (fc.fs === FC_STATUS.WAIT) {
        fcWaitCount++;
        if (fcWaitCount > 20) throw new Error("ISO-TP Flow Control WAIT limit exceeded");
        fcPromise = waitForFc();
        fc = await fcPromise;
      }
      if (fc.fs === FC_STATUS.OVERFLOW) {
        throw new Error("ISO-TP Flow Control Overflow (0x32) from ECU");
      }
      if (fc.fs !== FC_STATUS.CTS) {
        throw new Error(`Invalid ISO-TP Flow Control status: 0x${fc.fs.toString(16)}`);
      }

      const bs = fc.bs; // 0 = unlimited
      const stMinMs = stMinToMs(fc.stMin);
      let blockSent = 0;

      while (offset < payload.length && (bs === 0 || blockSent < bs)) {
        const chunkCap = effDl - 1;
        const chunk = payload.subarray(offset, offset + chunkCap);
        offset += chunk.length;
        const cfPci = Buffer.from([0x20 | (sn & 0x0f)]);
        sn = (sn + 1) & 0x0f;
        blockSent++;

        const needMoreFc = offset < payload.length && bs > 0 && blockSent >= bs;
        if (needMoreFc) fcPromise = waitForFc();

        await this._sendRawCan(txId, Buffer.concat([extPrefix, cfPci, chunk]), opts);

        if (offset < payload.length && stMinMs > 0 && !needMoreFc) {
          await sleep(stMinMs);
        }
      }
    }
  }

  /**
   * Send a physical ISO-TP request and await one complete reassembled ISO-TP response PDU.
   */
  async request(txId, rxId, pdu, userOpts = {}) {
    const opts = { ...this.defaults, ...userOpts };
    const timeoutMs = opts.timeoutMs ?? 2000;
    if (rxId !== null && rxId !== undefined) this.activePairs.set(rxId, txId);

    return new Promise((resolve, reject) => {
      const listener = {
        rxId,
        ext: opts.ext !== undefined ? Boolean(opts.ext) : rxId > 0x7ff,
        onPdu: (evt) => {
          cleanup();
          resolve(evt);
        },
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`ISO-TP response timeout (${timeoutMs} ms) on 0x${rxId.toString(16).toUpperCase()}`));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        this.pduListeners.delete(listener);
      };

      this.pduListeners.add(listener);
      this.sendPdu(txId, rxId, pdu, opts).catch((err) => {
        cleanup();
        reject(err);
      });
    });
  }

  /**
   * Send a functional broadcast PDU (e.g. 0x7DF or 0x18DB33F1) and collect all ECU responses
   * arriving within listenWindowMs across an ID range or list.
   */
  async broadcast(txId, rxIds, pdu, userOpts = {}) {
    const opts = { ...this.defaults, ...userOpts };
    const listenWindowMs = opts.listenWindowMs ?? 350;
    const rxSet = rxIds ? new Set(rxIds) : null;
    const responses = [];

    const listener = {
      rxId: null,
      rxSet,
      ext: opts.ext !== undefined ? Boolean(opts.ext) : txId > 0x7ff,
      onPdu: (evt) => {
        responses.push(evt);
      },
    };
    this.pduListeners.add(listener);
    try {
      // Functional addressing must always fit in Single Frame
      await this.sendPdu(txId, null, pdu, opts);
      await sleep(listenWindowMs);
      return responses;
    } finally {
      this.pduListeners.delete(listener);
    }
  }

  /**
   * Map a response CAN ID back to the matching request CAN ID for sending Flow Control.
   * Users can customize or override via opts.txIdMap or standard 0x7E8->0x7E0 / 0x18DAxxF1 rules.
   */
  resolveTxIdForRx(rxId, ext, opts = {}) {
    if (opts.txIdMap && opts.txIdMap.has(rxId)) return opts.txIdMap.get(rxId);
    if (this.activePairs.has(rxId)) return this.activePairs.get(rxId);
    if (ext && (rxId & 0xffff0000) === 0x18da0000) {
      const sa = (rxId >> 8) & 0xff;
      const ta = rxId & 0xff;
      return encodeNormalFixedId(sa, ta, false);
    }
    if (!ext && rxId >= 0x7e8 && rxId <= 0x7ef) return rxId - 8;
    if (!ext && rxId >= 0x760 && rxId <= 0x77f) return rxId - 0x20;
    if (!ext && rxId === 0x7bb) return 0x79b; // Renault LBC
    return null;
  }

  _fcKey(rxId, opts) {
    const ext = opts.ext !== undefined ? Boolean(opts.ext) : rxId > 0x7ff;
    return `${rxId}:${ext ? 1 : 0}`;
  }

  _isInterestedInId(canId, ext) {
    if (this.defaults.promiscuous) return true;
    if (this.watchIds.has(canId)) return true;
    if (this.activePairs.has(canId)) return true;
    const key = `${canId}:${ext ? 1 : 0}`;
    if (this.rxSessions.has(key) || this.txFcWaiters.has(key)) return true;
    for (const l of this.pduListeners) {
      if (l.rxId === canId) return true;
      if (l.rxSet && l.rxSet.has(canId)) return true;
      if (l.rxId === null && !l.rxSet) return true;
    }
    return false;
  }

  _handleIncomingFrame(fr) {
    if (!this._isInterestedInId(fr.canId, Boolean(fr.ext))) return;
    const data = fr.dataHex ? Buffer.from(fr.dataHex, "hex") : Buffer.isBuffer(fr.data) ? fr.data : Buffer.from(fr.data || []);
    if (data.length === 0) return;

    const extAddrMode = this.defaults.extAddress !== null && this.defaults.extAddress !== undefined;
    const offset = extAddrMode ? 1 : 0;
    if (data.length <= offset) return;

    const pciByte = data[offset];
    const pciType = (pciByte >> 4) & 0x0f;

    // 1. Flow Control frame for an active TX
    if (pciType === PCI_TYPE.FC) {
      const fcKey = `${fr.canId}:${fr.ext ? 1 : 0}`;
      const waiter = this.txFcWaiters.get(fcKey);
      if (waiter && data.length >= offset + 3) {
        this.txFcWaiters.delete(fcKey);
        waiter.resolve({
          fs: pciByte & 0x0f,
          bs: data[offset + 1],
          stMin: data[offset + 2],
        });
      }
      return;
    }

    // 2. Single Frame
    if (pciType === PCI_TYPE.SF) {
      let sfDl = pciByte & 0x0f;
      let startIdx = offset + 1;
      if (sfDl === 0 && fr.fdf && data.length >= offset + 2) {
        // ISO 15765-2:2016 CAN-FD Extended Single Frame
        sfDl = data[offset + 1];
        startIdx = offset + 2;
      }
      if (sfDl === 0 || startIdx + sfDl > data.length) return;
      const pdu = data.subarray(startIdx, startIdx + sfDl);
      this._dispatchPdu({ canId: fr.canId, ext: Boolean(fr.ext), fdf: Boolean(fr.fdf), brs: Boolean(fr.brs), pdu, t: fr.t });
      return;
    }

    // 3. First Frame
    const sessKey = `${fr.canId}:${fr.ext ? 1 : 0}`;
    if (pciType === PCI_TYPE.FF) {
      if (data.length < offset + 2) return;
      let ffDl = ((pciByte & 0x0f) << 8) | data[offset + 1];
      let startIdx = offset + 2;
      if (ffDl === 0) {
        if (data.length < offset + 6) return;
        ffDl = data.readUInt32BE(offset + 2);
        startIdx = offset + 6;
      }
      if (ffDl > this.defaults.maxRxBytes) {
        this._sendFlowControl(fr, FC_STATUS.OVERFLOW);
        return;
      }

      const prev = this.rxSessions.get(sessKey);
      if (prev) clearTimeout(prev.timer);

      const firstChunk = data.subarray(startIdx);
      const chunks = [Buffer.from(firstChunk)];
      const received = firstChunk.length;

      if (received >= ffDl) {
        const pdu = Buffer.concat(chunks).subarray(0, ffDl);
        this._dispatchPdu({ canId: fr.canId, ext: Boolean(fr.ext), fdf: Boolean(fr.fdf), brs: Boolean(fr.brs), pdu, t: fr.t });
        return;
      }

      const sess = {
        canId: fr.canId,
        ext: Boolean(fr.ext),
        fdf: Boolean(fr.fdf),
        brs: Boolean(fr.brs),
        totalLen: ffDl,
        received,
        chunks,
        nextSn: 1,
        blockCount: 0,
        timer: setTimeout(() => this.rxSessions.delete(sessKey), this.defaults.nCrMs),
      };
      this.rxSessions.set(sessKey, sess);
      this._sendFlowControl(fr, FC_STATUS.CTS);
      return;
    }

    // 4. Consecutive Frame
    if (pciType === PCI_TYPE.CF) {
      const sess = this.rxSessions.get(sessKey);
      if (!sess) return;
      const sn = pciByte & 0x0f;
      if (sn !== sess.nextSn) {
        clearTimeout(sess.timer);
        this.rxSessions.delete(sessKey);
        const err = new Error(`ISO-TP CF sequence mismatch on 0x${fr.canId.toString(16)}: got ${sn}, expected ${sess.nextSn}`);
        this.emit("isotp_error", err);
        if (this.listenerCount("error") > 0) this.emit("error", err);
        return;
      }

      clearTimeout(sess.timer);
      const remaining = sess.totalLen - sess.received;
      const chunk = data.subarray(offset + 1, offset + 1 + remaining);
      sess.chunks.push(Buffer.from(chunk));
      sess.received += chunk.length;
      sess.nextSn = (sess.nextSn + 1) & 0x0f;
      sess.blockCount++;

      if (sess.received >= sess.totalLen) {
        this.rxSessions.delete(sessKey);
        const pdu = Buffer.concat(sess.chunks).subarray(0, sess.totalLen);
        this._dispatchPdu({ canId: sess.canId, ext: sess.ext, fdf: sess.fdf, brs: sess.brs, pdu, t: fr.t });
        return;
      }

      sess.timer = setTimeout(() => this.rxSessions.delete(sessKey), this.defaults.nCrMs);
      if (this.defaults.blockSize > 0 && sess.blockCount >= this.defaults.blockSize) {
        sess.blockCount = 0;
        this._sendFlowControl(fr, FC_STATUS.CTS);
      }
    }
  }

  _sendFlowControl(rxFrame, fs) {
    const txId = this.resolveTxIdForRx(rxFrame.canId, Boolean(rxFrame.ext), this.defaults);
    if (txId === null || txId === undefined) return;
    const extPrefix =
      this.defaults.extAddress !== null && this.defaults.extAddress !== undefined
        ? Buffer.from([this.defaults.extAddress & 0xff])
        : Buffer.alloc(0);
    const fc = Buffer.from([0x30 | (fs & 0x0f), this.defaults.blockSize & 0xff, this.defaults.stMin & 0xff]);
    this._sendRawCan(txId, Buffer.concat([extPrefix, fc]), {
      ...this.defaults,
      fdf: Boolean(rxFrame.fdf),
      brs: Boolean(rxFrame.brs),
      ext: Boolean(rxFrame.ext),
    }).catch(() => {});
  }

  _dispatchPdu(evt) {
    this.emit("pdu", evt);
    for (const l of this.pduListeners) {
      if (l.rxId !== null && l.rxId !== evt.canId) continue;
      if (l.rxSet && !l.rxSet.has(evt.canId)) continue;
      l.onPdu(evt);
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  IsoTpTransport,
  PCI_TYPE,
  FC_STATUS,
  padFrameBytes,
  stMinToMs,
  encodeNormalFixedId,
};
