"use strict";

const { IsoTpTransport } = require("../obd/isotp");
const { VirtualDiagnosticEcu } = require("../obd/virtualEcu");
const { VirtualNodeAdapter } = require("../virtualBus");
const { normalizeCanId, canIdHex } = require("./catalog");
const { encodeValue, decodeValue, findKey } = require("./ecuData");

const DEFAULT_VIN = "VF1VIRTUAL0000001";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashName(name) {
  let hash = 0;
  for (let i = 0; i < String(name).length; i++) {
    hash = (hash * 31 + String(name).charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function bitsMax(bits) {
  const n = Math.max(1, Math.min(64, Number(bits) || 8));
  return (1n << BigInt(n)) - 1n;
}

function asciiHex(text, bytesCount) {
  const count = Math.max(1, Number(bytesCount) || text.length);
  const input = Buffer.from(String(text), "ascii");
  const out = Buffer.alloc(count, 0x20);
  input.copy(out, 0, 0, Math.min(input.length, count));
  return out.toString("hex").toUpperCase();
}

/**
 * Generic virtual ECU that answers DDT4all requests from a real ECU definition
 * with synthetic values.  Writes are captured and reflected by subsequent
 * reads that use the same data-item name.
 */
class VirtualDdt4allEcu {
  constructor(options = {}) {
    const { adapter, catalog, href, name, vin, identity = null, latencyMs = 3, logger = null } = options;
    if (!adapter || !adapter.virtualBus) throw new Error("VirtualDdt4allEcu requires a virtual adapter");
    if (!catalog || !href) throw new Error("VirtualDdt4allEcu requires a catalog and ECU href");

    this.href = href;
    this.name = name || href;
    this.definition = catalog.getDefinition(href);
    this.data = this.definition.data || {};
    this.requests = Array.isArray(this.definition.requests) ? this.definition.requests : [];
    this.endian = this.definition.endian || "";
    this.vin = vin || DEFAULT_VIN;
    this.identity = identity;
    this.latencyMs = Math.max(0, Number(latencyMs) || 0);
    this.logger = logger;
    this.destroyed = false;
    this.rawState = new Map();

    const obd = this.definition.obd || {};
    this.rxId = normalizeCanId(obd.send_id); // tester -> ECU
    this.txId = normalizeCanId(obd.recv_id); // ECU -> tester
    if (this.rxId === null || this.txId === null) {
      throw new Error(`ECU definition ${href} has no usable CAN request/response IDs`);
    }
    this.ext = this.txId > 0x7ff || this.rxId > 0x7ff;

    this.node = new VirtualNodeAdapter(adapter.virtualBus, this.name);
    this.isotp = new IsoTpTransport(this.node, {
      fdf: false,
      brs: false,
      txDl: 8,
      padByte: 0x00,
      watchIds: [this.rxId],
      txIdMap: new Map([[this.rxId, this.txId]]),
      ext: this.ext,
    });
    this.isotp.on("error", () => {});
    this.isotp.on("pdu", (evt) => {
      if (evt.canId !== this.rxId) return;
      this._handleRequest(evt).catch((err) => {
        if (this.logger) this.logger(`Virtual ECU ${this.name} request error: ${err.message}`);
      });
    });

    this._buildRequestIndex();
  }

  _buildRequestIndex() {
    this.exactRequests = new Map();
    this.prefixRequests = [];
    for (const request of this.requests) {
      if (!request || typeof request.name !== "string") continue;
      const hex = String(request.sentbytes || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
      if (!hex) continue;
      if (!this.exactRequests.has(hex)) this.exactRequests.set(hex, request);

      const sendItems = request.sendbyte_dataitems || {};
      const firstBytes = Object.values(sendItems)
        .map((item) => Number(item?.firstbyte || 0))
        .filter((value) => value > 1);
      if (firstBytes.length > 0) {
        const prefixLen = (Math.min(...firstBytes) - 1) * 2;
        if (prefixLen > 0 && prefixLen < hex.length) {
          this.prefixRequests.push({ prefix: hex.slice(0, prefixLen), request });
        }
      }
    }
    this.prefixRequests.sort((a, b) => b.prefix.length - a.prefix.length);
  }

  _findRequest(pduHex) {
    const exact = this.exactRequests.get(pduHex);
    if (exact) return exact;
    for (const matcher of this.prefixRequests) {
      if (pduHex.length >= matcher.prefix.length && pduHex.startsWith(matcher.prefix)) {
        return matcher.request;
      }
    }
    return null;
  }

  _syntheticRawHex(dataName, dataDef, nowSec) {
    const bits = Math.max(1, Math.min(1024, Number(dataDef.bitscount ?? 8)));
    if (/VIN/i.test(dataName) && bits >= 8) {
      return asciiHex(this.vin, Math.min(17, Math.max(1, Math.floor(bits / 8))));
    }
    if (dataDef.bytesascii) {
      let text;
      if (/VIN/i.test(dataName)) text = this.vin;
      else if (/DATE|DAY|MONTH|YEAR/i.test(dataName)) text = "2026-01-01";
      else if (/SERIAL|NUMBER|ID/i.test(dataName)) text = "VIRTUAL123456";
      else text = "VIRTUAL";
      return asciiHex(text, dataDef.bytescount || Math.ceil(bits / 8));
    }

    if (dataDef.lists && Object.keys(dataDef.lists).length > 0) {
      const keys = Object.keys(dataDef.lists).filter((key) => /^-?\d+$/.test(key));
      if (keys.length > 0) {
        const index = (Math.floor(nowSec / 2) + hashName(dataName)) % keys.length;
        const key = BigInt(keys[index]);
        return (key < 0n ? key & bitsMax(bits) : key).toString(16);
      }
    }

    const hash = hashName(dataName);
    if (bits <= 32) {
      const max = Number(bitsMax(bits));
      const wave = (Math.sin(nowSec * 0.6 + (hash % 360) * (Math.PI / 180)) + 1) / 2;
      const raw = Math.max(0, Math.min(max, Math.floor(wave * max)));
      return raw.toString(16);
    }
    const raw = (BigInt(hash % 1000) + BigInt(Math.floor(nowSec) % 1000)) & bitsMax(bits);
    return raw.toString(16);
  }

  _buildSyntheticResponse(request, requestPdu) {
    const receiveItems = request.receivebyte_dataitems || {};
    let length = Math.max(8, requestPdu.length + 1);
    for (const [dataName, item] of Object.entries(receiveItems)) {
      if (!item || !item.firstbyte) continue;
      const dataDef = this.data[findKey(this.data, dataName)];
      if (!dataDef) continue;
      const bits = Math.max(1, Number(dataDef.bitscount ?? 8));
      const required = Math.ceil((bits + Number(item.bitoffset || 0)) / 8);
      length = Math.max(length, Number(item.firstbyte) - 1 + required);
    }

    const response = Buffer.alloc(length, 0x00);
    response[0] = (requestPdu[0] + 0x40) & 0xff;
    requestPdu.copy(response, 1, 1, Math.min(requestPdu.length, response.length));
    const bytes = Array.from(response).map((byte) => byte.toString(16).padStart(2, "0"));
    const nowSec = Date.now() / 1000;

    for (const [dataName, item] of Object.entries(receiveItems)) {
      if (!item || !item.firstbyte) continue;
      const dataKey = findKey(this.data, dataName);
      if (!dataKey) continue;
      const dataDef = this.data[dataKey];
      const rawHex = this.rawState.get(dataName) ?? this._syntheticRawHex(dataName, dataDef, nowSec);
      const rawDef = { ...dataDef, scaled: false, signed: false, bytesascii: false, lists: null, byte: false };
      try {
        encodeValue(rawDef, item, rawHex, bytes, this.endian);
      } catch (err) {
        if (this.logger) this.logger(`Virtual ECU ${this.name}: cannot synthesize ${dataName}: ${err.message}`);
      }
    }

    return Buffer.from(bytes.join(""), "hex");
  }

  _captureWrite(request, requestPdu) {
    const hex = requestPdu.toString("hex").toUpperCase();
    for (const [dataName, item] of Object.entries(request.sendbyte_dataitems || {})) {
      if (!item || !item.firstbyte) continue;
      const dataKey = findKey(this.data, dataName);
      if (!dataKey) continue;
      try {
        const decoded = decodeValue(this.data[dataKey], item, hex, this.endian);
        if (decoded && decoded.rawHex !== null && decoded.rawHex !== undefined) {
          this.rawState.set(dataName, decoded.rawHex);
        }
      } catch {}
    }
  }

  _obdResponse(pdu, evt) {
    const sid = pdu[0];
    if (sid === 0x01 && pdu.length >= 2) {
      const pid = pdu[1];
      if (pid === 0x00) return Buffer.from([0x41, 0x00, 0xbe, 0x1f, 0xa8, 0x13]);
      if (pid === 0x0d) return Buffer.from([0x41, 0x0d, 64]);
      if (pid === 0x42) return Buffer.from([0x41, 0x42, 0x30, 0xd4]); // 12.500 V
      if (pid === 0x5b) return Buffer.from([0x41, 0x5b, 0x80]); // 50 %
    }
    if (sid === 0x09 && pdu[1] === 0x02) {
      return Buffer.concat([Buffer.from([0x49, 0x02, 0x01]), Buffer.from(this.vin, "ascii")]);
    }
    return null;
  }

  _identityResponse(pdu) {
    if (!this.identity) return null;
    if (pdu.length < 3) return null;
    const did = (pdu[1] << 8) | pdu[2];
    if (did === 0xf1a0) {
      const version = Number.parseInt(String(this.identity.diagnostic_version || ""), 10);
      if (!Number.isFinite(version)) return null;
      return Buffer.from([0x62, 0xf1, 0xa0, version & 0xff]);
    }
    if (did === 0xf18a) return Buffer.concat([Buffer.from([0x62, 0xf1, 0x8a]), Buffer.from(String(this.identity.supplier_code || ""), "ascii")]);
    if (did === 0xf194) return Buffer.concat([Buffer.from([0x62, 0xf1, 0x94]), Buffer.from(String(this.identity.soft_version || ""), "ascii")]);
    if (did === 0xf195) return Buffer.concat([Buffer.from([0x62, 0xf1, 0x95]), Buffer.from(String(this.identity.version || ""), "ascii")]);
    return null;
  }

  async _handleRequest(evt) {
    const pdu = Buffer.from(evt.pdu);
    if (pdu.length === 0) return;
    const sid = pdu[0];
    const pduHex = pdu.toString("hex").toUpperCase();

    // TesterPresent
    if (sid === 0x3e) {
      const sub = pdu[1] ?? 0x00;
      if ((sub & 0x80) !== 0) return;
      return this._reply(Buffer.from([0x7e, sub & 0x7f]), evt);
    }

    // DiagnosticSessionControl: report a typical P2/P2* so the UI is happy.
    if (sid === 0x10) {
      const sub = pdu[1] ?? 0x01;
      return this._reply(Buffer.from([0x50, sub & 0x7f, 0x00, 0x32, 0x01, 0xf4]), evt);
    }

    if (sid === 0x11) {
      return this._reply(Buffer.from([0x51, (pdu[1] ?? 0x01) & 0x7f]), evt);
    }

    if (sid === 0x14) {
      return this._reply(Buffer.from([0x54]), evt);
    }

    if (sid === 0x19) {
      const sub = pdu[1] ?? 0x01;
      if (sub === 0x01) return this._reply(Buffer.from([0x59, 0x01, 0xff, 0x01, 0x00, 0x00]), evt);
      return this._reply(Buffer.from([0x59, sub, 0xff]), evt);
    }

    // SecurityAccess: hand out a deterministic seed and accept any key.
    if (sid === 0x27 && pdu.length >= 2) {
      const sub = pdu[1];
      if (sub % 2 === 1) return this._reply(Buffer.from([0x67, sub, 0x12, 0x34, 0x56, 0x78]), evt);
      return this._reply(Buffer.from([0x67, sub]), evt);
    }

    if (sid === 0x22) {
      const identityResponse = this._identityResponse(pdu);
      if (identityResponse) return this._reply(identityResponse, evt);
    }

    const request = this._findRequest(pduHex);
    if (request) {
      if (request.sendbyte_dataitems && Object.keys(request.sendbyte_dataitems).length > 0) {
        this._captureWrite(request, pdu);
      }
      return this._reply(this._buildSyntheticResponse(request, pdu), evt);
    }

    const obd = this._obdResponse(pdu, evt);
    if (obd) return this._reply(obd, evt);

    if (sid === 0x22) {
      return this._reply(Buffer.from([0x7f, 0x22, 0x31]), evt);
    }
    return this._reply(Buffer.from([0x7f, sid, 0x11]), evt);
  }

  async _reply(pdu, evt) {
    if (this.destroyed) return;
    if (this.latencyMs > 0) await sleep(this.latencyMs);
    if (this.destroyed) return;
    const fdf = Boolean(evt.fdf);
    await this.isotp.sendPdu(this.txId, this.rxId, pdu, {
      fdf,
      brs: fdf && Boolean(evt.brs),
      txDl: fdf ? 64 : 8,
      ext: Boolean(evt.ext),
      padByte: 0x00,
    });
  }

  getInfo() {
    return {
      kind: "ddt4all",
      name: this.name,
      href: this.href,
      ecuname: this.definition.ecuname || this.name,
      txIdHex: canIdHex(this.txId),
      rxIdHex: canIdHex(this.rxId),
      ext: this.ext,
      requestCount: this.requests.length,
    };
  }

  destroy() {
    this.destroyed = true;
    try {
      this.isotp.destroy();
    } catch {}
    try {
      this.node.destroy();
    } catch {}
  }
}

function findXcbEcu(catalog, wantedName, fallbackPattern) {
  const ecus = catalog.listEcus("XCB");
  let match = ecus.find((ecu) => ecu.ecuname === wantedName);
  if (!match && fallbackPattern) match = ecus.find((ecu) => fallbackPattern.test(ecu.ecuname));
  return match || null;
}

/**
 * Create the default set of virtual ECUs for the XCB / Megane E-Tech project
 * plus a standard OBD-II ECM. Definitions are found in the supplied catalog
 * so the emulation stays aligned with the installed ecu.zip.
 */
function createVirtualEcus(adapter, options = {}) {
  const { catalog, logger = null, vin = DEFAULT_VIN } = options;
  if (!adapter || !adapter.virtualBus) return [];
  if (!catalog) throw new Error("createVirtualEcus requires a DDT4all catalog");

  const selections = [
    { name: "Body Control Module", wanted: "C1A_HS_Run2_BCM_DDT_800", pattern: /C1A_HS_Run2_BCM_DDT_(800|850|810)/i },
    { name: "ESC / ABS", wanted: "ESC_HEVx_C1A_HS_UDS_V2.5", pattern: /ESC_HEVx_C1A.*UDS/i },
    { name: "Battery Controller", wanted: "RBMS_MCPU_EV2020_2000CL_V1.6", pattern: /RBMS_MCPU_EV2020/i },
    { name: "Front Camera", wanted: "FrontCamera_SUV_SW7p2_V3", pattern: /FrontCamera_SUV/i },
    { name: "Audio Amplifier", wanted: "A_IVI2_Audio_Amplifier_v1.3", pattern: /A_IVI2_Audio_Amplifier/i },
    { name: "HVAC", wanted: "C1AHSEVO_HPCU_UDS_v5", pattern: /C1AHSEVO_HPCU/i },
  ];

  const created = [];
  const seen = new Set();
  for (const selection of selections) {
    const ecu = findXcbEcu(catalog, selection.wanted, selection.pattern);
    if (!ecu || seen.has(ecu.href)) continue;
    seen.add(ecu.href);
    try {
      const virtual = new VirtualDdt4allEcu({
        adapter,
        catalog,
        href: ecu.href,
        name: `${selection.name} · ${ecu.ecuname}`,
        identity: catalog.getAutoidents(ecu.href).slice(-1)[0] || null,
        vin,
        latencyMs: 3,
        logger,
      });
      created.push(virtual);
      if (logger) logger(`Virtual ECU attached: ${virtual.name} (${canIdHex(virtual.txId)} ← ${canIdHex(virtual.rxId)})`);
    } catch (err) {
      if (logger) logger(`Cannot attach virtual ECU ${selection.name}: ${err.message}`);
    }
  }

  // Standard OBD-II ECM at 0x7E0 / 0x7E8 for the generic OBD/UDS UI.
  try {
    const node = new VirtualNodeAdapter(adapter.virtualBus, "OBD-II ECM");
    const obdEcu = new VirtualDiagnosticEcu(node, {
      txId: 0x7e8,
      rxId: 0x7e0,
      fdf: false,
      vin,
    });
    created.push({
      href: null,
      name: "OBD-II ECM",
      getInfo: () => ({
        kind: "obd",
        name: "OBD-II ECM",
        href: null,
        ecuname: "OBD-II ECM",
        txIdHex: "0x7E8",
        rxIdHex: "0x7E0",
        ext: false,
        requestCount: 0,
      }),
      destroy: () => {
        try {
          obdEcu.destroy();
        } catch {}
        try {
          node.destroy();
        } catch {}
      },
    });
    if (logger) logger("Virtual ECU attached: OBD-II ECM (0x7E8 ← 0x7E0)");
  } catch (err) {
    if (logger) logger(`Cannot attach virtual OBD-II ECU: ${err.message}`);
  }

  return created;
}

module.exports = {
  VirtualDdt4allEcu,
  createVirtualEcus,
  DEFAULT_VIN,
};
