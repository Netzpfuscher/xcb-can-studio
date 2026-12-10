"use strict";

const { IsoTpTransport } = require("./isotp");

/**
 * Simulated ECU responder for offline unit & integration tests of
 * Classic CAN & CAN-FD ISO-TP + UDS + SAE J1979 OBD-II.
 */
class VirtualDiagnosticEcu {
  constructor(adapter, opts = {}) {
    this.adapter = adapter;
    this.txId = opts.txId ?? 0x7e8; // ECU response ID
    this.rxId = opts.rxId ?? 0x7e0; // ECU request ID
    this.vin = opts.vin || "VF1RCB00668123456";
    this.partNo = opts.partNo || "284A19876R_XCB";
    this.swVer = opts.swVer || "XCB_SW_25.12";
    this.simulatePending = Boolean(opts.simulatePending);
    this.dtcs = opts.dtcs || [
      { bytes: [0x01, 0x23, 0x1c], status: 0x09 }, // P0123-1C confirmed
      { bytes: [0xc1, 0x00, 0x87], status: 0x24 }, // U0100-87 pending
    ];

    this.isotp = new IsoTpTransport(adapter, {
      fdf: Boolean(opts.fdf),
      brs: Boolean(opts.brs),
      txDl: opts.fdf ? 64 : 8,
      watchIds: [this.rxId, 0x7df],
      txIdMap: new Map([[this.rxId, this.txId]]),
    });

    this.isotp.on("pdu", (evt) => {
      if (evt.canId !== this.rxId && evt.canId !== 0x7df) return;
      this._handleRequest(evt).catch(() => {});
    });
  }

  destroy() {
    this.isotp.destroy();
  }

  async _reply(pdu, evt) {
    await this.isotp.sendPdu(this.txId, this.rxId, pdu, {
      fdf: evt.fdf,
      brs: evt.brs,
      txDl: evt.fdf ? 64 : 8,
      ext: evt.ext,
    });
  }

  async _handleRequest(evt) {
    const req = evt.pdu;
    if (!req || req.length === 0) return;
    const sid = req[0];

    // TesterPresent (0x3E)
    if (sid === 0x3e) {
      if ((req[1] & 0x80) !== 0) return;
      return this._reply(Buffer.from([0x7e, req[1] & 0x7f]), evt);
    }

    // DiagnosticSessionControl (0x10)
    if (sid === 0x10) {
      return this._reply(Buffer.from([0x50, req[1] & 0x7f, 0x00, 0x32, 0x01, 0xf4]), evt);
    }

    // ReadDataByIdentifier (0x22)
    if (sid === 0x22 && req.length >= 3) {
      const did = req.readUInt16BE(1);
      if (this.simulatePending && did === 0xf190) {
        await this._reply(Buffer.from([0x7f, 0x22, 0x78]), evt);
        await new Promise((r) => setTimeout(r, 40));
      }
      const table = {
        0xf190: Buffer.from(this.vin, "ascii"),
        0xf187: Buffer.from(this.partNo, "ascii"),
        0xf195: Buffer.from(this.swVer, "ascii"),
        0xf186: Buffer.from([0x03]),
      };
      if (table[did]) {
        const hdr = Buffer.alloc(3);
        hdr[0] = 0x62;
        hdr.writeUInt16BE(did, 1);
        return this._reply(Buffer.concat([hdr, table[did]]), evt);
      }
      return this._reply(Buffer.from([0x7f, 0x22, 0x31]), evt);
    }

    // ReadDTCInformation (0x19)
    if (sid === 0x19 && req.length >= 2) {
      const sub = req[1];
      if (sub === 0x01) {
        const mask = req[2] ?? 0xff;
        const count = this.dtcs.filter((d) => (d.status & mask) !== 0).length;
        return this._reply(Buffer.from([0x59, 0x01, 0xff, 0x01, (count >> 8) & 0xff, count & 0xff]), evt);
      }
      if (sub === 0x02) {
        const mask = req[2] ?? 0xff;
        const list = this.dtcs.filter((d) => (d.status & mask) !== 0);
        const out = [0x59, 0x02, 0xff];
        for (const d of list) out.push(...d.bytes, d.status);
        return this._reply(Buffer.from(out), evt);
      }
    }

    // ClearDiagnosticInformation (0x14)
    if (sid === 0x14) {
      this.dtcs = [];
      return this._reply(Buffer.from([0x54]), evt);
    }

    // SAE J1979 Mode 0x01
    if (sid === 0x01 && req.length >= 2) {
      const pid = req[1];
      if (pid === 0x00) return this._reply(Buffer.from([0x41, 0x00, 0x18, 0x18, 0x00, 0x00]), evt);
      if (pid === 0x0d) return this._reply(Buffer.from([0x41, 0x0d, 64]), evt);
      if (pid === 0x42) return this._reply(Buffer.from([0x41, 0x42, 0x30, 0xd4]), evt); // 12.500 V
    }

    // SAE J1979 Mode 0x09 PID 0x02 VIN
    if (sid === 0x09 && req[1] === 0x02) {
      return this._reply(Buffer.concat([Buffer.from([0x49, 0x02, 0x01]), Buffer.from(this.vin, "ascii")]), evt);
    }

    return this._reply(Buffer.from([0x7f, sid, 0x11]), evt);
  }
}

module.exports = { VirtualDiagnosticEcu };
