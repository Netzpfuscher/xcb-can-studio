"use strict";

const { IsoTpTransport, encodeNormalFixedId } = require("./isotp");
const { UdsClient, COMMON_DIDS } = require("./uds");

/**
 * Known standard OBD-II and Renault/EV ECU physical request/response CAN ID pairs.
 */
const STANDARD_ECU_PAIRS = [
  { name: "ECM / Powertrain #0", txId: 0x7e0, rxId: 0x7e8 },
  { name: "TCM / Powertrain #1", txId: 0x7e1, rxId: 0x7e9 },
  { name: "ABS / VDC #2", txId: 0x7e2, rxId: 0x7ea },
  { name: "SRS / Airbag #3", txId: 0x7e3, rxId: 0x7eb },
  { name: "HEVC / VCM (EV) #4", txId: 0x7e4, rxId: 0x7ec },
  { name: "OBC / Charger #5", txId: 0x7e5, rxId: 0x7ed },
  { name: "Gateway / ADAS #6", txId: 0x7e6, rxId: 0x7ee },
  { name: "ECU #7", txId: 0x7e7, rxId: 0x7ef },
  // Renault-Nissan Common Physical Pairs
  { name: "Renault ABS/VDC", txId: 0x740, rxId: 0x760 },
  { name: "Renault EPS", txId: 0x742, rxId: 0x762 },
  { name: "Renault METER / Cluster", txId: 0x743, rxId: 0x763 },
  { name: "Renault HVAC", txId: 0x744, rxId: 0x764 },
  { name: "Renault BCM", txId: 0x745, rxId: 0x765 },
  { name: "Renault LBC / BMS (HV Battery)", txId: 0x79b, rxId: 0x7bb },
];

class ObdInterface {
  constructor(adapter, config = {}) {
    this.adapter = adapter;
    this.config = {
      txId: 0x7e0,
      rxId: 0x7e8,
      functionalTxId: 0x7df,
      ext: false,
      fdf: false,
      brs: false,
      txDl: 8,
      padByte: 0xaa,
      stMin: 0x00,
      blockSize: 0x00,
      nBsMs: 1000,
      nCrMs: 1000,
      p2Ms: 1500,
      p2StarMs: 5000,
      ...config,
    };

    this.isotp = new IsoTpTransport(adapter, this.config);
    this.isotp.on("error", () => {}); // Prevent unhandled 'error' crash on bus noise
    this.uds = new UdsClient(this.isotp, this.config);
  }

  configure(partial = {}) {
    Object.assign(this.config, partial);
    if (this.config.fdf && (!partial.txDl && this.config.txDl <= 8)) {
      this.config.txDl = 64;
    } else if (!this.config.fdf) {
      this.config.txDl = 8;
    }
    Object.assign(this.isotp.defaults, this.config);
    if (partial.p2Ms !== undefined) this.uds.p2Ms = partial.p2Ms;
    if (partial.p2StarMs !== undefined) this.uds.p2StarMs = partial.p2StarMs;
    return this.getConfig();
  }

  getConfig() {
    return {
      ...this.config,
      testerPresentActive: Boolean(this.uds.testerPresentTimer),
    };
  }

  destroy() {
    this.uds.stopTesterPresent();
    this.isotp.destroy();
  }

  /**
   * Scan for responding ECUs via functional broadcast (0x7DF / 0x18DB33F1)
   * or physical sweep across STANDARD_ECU_PAIRS / custom ID range.
   */
  async scanEcus(opts = {}) {
    const mode = opts.mode || "standard"; // "functional" | "standard" | "range"
    const fdf = opts.fdf ?? this.config.fdf;
    const brs = opts.brs ?? this.config.brs;
    const ext = opts.ext ?? this.config.ext;
    const found = [];

    if (mode === "functional") {
      const funcTx = ext ? encodeNormalFixedId(0x33, 0xf1, true) : (opts.functionalTxId ?? this.config.functionalTxId);
      const rxList = await this.isotp.broadcast(funcTx, null, Buffer.from([0x3e, 0x00]), {
        fdf,
        brs,
        ext,
        listenWindowMs: opts.listenWindowMs ?? 350,
      });
      for (const r of rxList) {
        if (r.pdu[0] === 0x7e || r.pdu[0] === 0x7f) {
          const txId = this.isotp.resolveTxIdForRx(r.canId, r.ext) ?? (r.canId - 8);
          found.push({
            name: STANDARD_ECU_PAIRS.find((p) => p.rxId === r.canId)?.name || `ECU_0x${r.canId.toString(16).toUpperCase()}`,
            txId,
            rxId: r.canId,
            fdf: r.fdf,
            ext: r.ext,
          });
        }
      }
    } else {
      const pairs =
        mode === "range"
          ? buildRangePairs(opts.startId ?? 0x7e0, opts.endId ?? 0x7e7, opts.offset ?? 8)
          : STANDARD_ECU_PAIRS;

      for (const pair of pairs) {
        try {
          const res = await this.uds.testerPresent(pair.txId, pair.rxId, false, {
            fdf,
            brs,
            ext,
            p2Ms: opts.perEcuTimeoutMs ?? 120,
          });
          if (res.ok) {
            found.push({ ...pair, fdf: Boolean(fdf), ext: Boolean(ext) });
          }
        } catch {
          // No response from this ECU address
        }
      }
    }

    // Query basic identification DIDs (VIN 0xF190, PartNo 0xF187, SWVer 0xF195, DTC count 19 01 FF)
    for (const ecu of found) {
      ecu.ident = {};
      for (const did of [0xf190, 0xf187, 0xf195]) {
        try {
          const r = await this.uds.readDataByIdentifier(ecu.txId, ecu.rxId, did, {
            fdf: ecu.fdf,
            brs,
            ext: ecu.ext,
            p2Ms: 300,
          });
          if (r.items[0]) {
            ecu.ident[COMMON_DIDS[did]?.name || `0x${did.toString(16)}`] = r.items[0].ascii || r.items[0].dataHex;
          }
        } catch {}
      }
      try {
        const cnt = await this.uds.readDtcCountByStatusMask(ecu.txId, ecu.rxId, 0xff, {
          fdf: ecu.fdf,
          brs,
          ext: ecu.ext,
          p2Ms: 300,
        });
        ecu.dtcCount = cnt.count;
      } catch {}
    }

    return found;
  }
}

function buildRangePairs(startId, endId, offset = 8) {
  const out = [];
  for (let tx = startId; tx <= endId; tx++) {
    out.push({
      name: `ECU_0x${tx.toString(16).toUpperCase()}`,
      txId: tx,
      rxId: tx + offset,
    });
  }
  return out;
}

module.exports = {
  ObdInterface,
  STANDARD_ECU_PAIRS,
};
