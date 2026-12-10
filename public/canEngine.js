// Pure JS CAN / DBC / E2E / Bit-Field Engine

export function parseDBC(text) {
  const messages = new Map();
  let curId = null;

  const boRe = /^BO_\s+(\d+)\s+(\S+)\s*:\s*(\d+)\s+(\S+)/;
  const sgRe = /^SG_\s+(\S+)\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(([^,]+),([^)]+)\)\s*\[([^|]+)\|([^\]]+)\]\s*"([^"]*)"\s*(.*)/;
  const cmBoRe = /^CM_\s+BO_\s+(\d+)\s+"(.*)"\s*;/;
  const cmSgRe = /^CM_\s+SG_\s+(\d+)\s+(\S+)\s+"(.*)"\s*;/;
  const valRe = /^VAL_\s+(\d+)\s+(\S+)\s+(.*)\s*;/;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      curId = null;
      continue;
    }

    const mBo = boRe.exec(line);
    if (mBo) {
      curId = Number(mBo[1]);
      messages.set(curId, {
        canId: curId,
        name: mBo[2],
        dlc: Number(mBo[3]),
        txNode: mBo[4],
        signals: [],
        comment: "",
        signalComments: {},
        values: {},
      });
      continue;
    }

    const mSg = sgRe.exec(line);
    if (mSg && curId !== null) {
      const msg = messages.get(curId);
      msg.signals.push({
        name: mSg[1],
        start: Number(mSg[2]),
        length: Number(mSg[3]),
        endian: mSg[4] === "0" ? "big" : "little",
        signed: mSg[5] === "-",
        scale: Number(mSg[6]),
        offset: Number(mSg[7]),
        min: Number(mSg[8]),
        max: Number(mSg[9]),
        unit: mSg[10],
        receivers: (mSg[11] || "Vector__XXX").trim() || "Vector__XXX",
        comment: "",
      });
      continue;
    }

    const mCm = cmBoRe.exec(line);
    if (mCm) {
      const cid = Number(mCm[1]);
      if (messages.has(cid)) messages.get(cid).comment = mCm[2];
      continue;
    }

    const mCmSg = cmSgRe.exec(line);
    if (mCmSg) {
      const cid = Number(mCmSg[1]);
      const sname = mCmSg[2];
      if (messages.has(cid)) {
        const msg = messages.get(cid);
        msg.signalComments[sname] = mCmSg[3];
        const sig = msg.signals.find((s) => s.name === sname);
        if (sig) sig.comment = mCmSg[3];
      }
      continue;
    }

    const mVal = valRe.exec(line);
    if (mVal) {
      const cid = Number(mVal[1]);
      const sigName = mVal[2];
      if (messages.has(cid)) {
        const map = {};
        const pairRe = /(\d+)\s+"([^"]*)"/g;
        let pm;
        while ((pm = pairRe.exec(mVal[3])) !== null) {
          map[Number(pm[1])] = pm[2];
        }
        messages.get(cid).values[sigName] = map;
      }
    }
  }

  return messages;
}

export const CAN_FD_DLC_TO_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];

export function dlcToLen(dlc) {
  if (dlc <= 8) return Math.max(0, dlc);
  return CAN_FD_DLC_TO_LEN[dlc] ?? 64;
}

export function parseDBCWithMeta(text) {
  const messages = parseDBC(text);
  let version = "";
  let fileComment = "";
  let nodes = [];
  let signalCount = 0;
  let valCount = 0;
  let fdMessages = 0;

  const verMatch = /^VERSION\s+"([^"]*)"/m.exec(text);
  if (verMatch) version = verMatch[1];

  const cmFileMatch = /^CM_\s+"([^"]*)"\s*;/m.exec(text);
  if (cmFileMatch) fileComment = cmFileMatch[1];

  const buMatch = /^BU_\s*:\s*(.*)$/m.exec(text);
  if (buMatch) nodes = buMatch[1].trim().split(/\s+/).filter(Boolean);

  for (const m of messages.values()) {
    signalCount += m.signals.length;
    valCount += Object.keys(m.values).length;
    if (m.dlc > 8) fdMessages++;
  }

  return {
    messages,
    meta: {
      version,
      fileComment,
      nodes,
      messageCount: messages.size,
      signalCount,
      valCount,
      fdMessages,
    },
  };
}

export function parseTrace(text) {
  const frames = [];
  const rawMarkers = [];
  const meta = {
    format: "unknown",
    headerDate: "",
    hasFd: false,
    classicCount: 0,
    fdCount: 0,
    negativeDtCount: 0,
    rawTStart: null,
    rawTEnd: null,
    markers: [],
  };

  const ascRe = /^\s*(\d+\.\d+)\s+(\d+)\s+([0-9a-fA-Fx]+)\s+(?:Rx|Tx)\s+d\s+(\d+)\s+((?:[0-9a-fA-F]{2}\s*)+)/;
  const ascFdRe = /^\s*(\d+\.\d+)\s+CANFD\s+(\d+)\s+(?:Rx|Tx)\s+([0-9a-fA-Fx]+)\s+(\d+)\s+(\d+)\s+([0-9a-fA-F]+)\s+(\d+)\s+((?:[0-9a-fA-F]{2}\s*)*)/i;
  const candumpFdRe = /^\s*\((\d+\.\d+)\)\s+(\S+)\s+([0-9a-fA-F]+)##([0-9a-fA-F])([0-9a-fA-F]*)/;
  const candumpRe = /^\s*\((\d+\.\d+)\)\s+(\S+)\s+([0-9a-fA-F]+)#([0-9a-fA-F]*)/;
  const ascMarkerRe = /^\s*(\d+\.\d+)\s+\/\/\s*MARKER\s*#?(\d*):\s*(.*?)(?:\s*\([^)]*\))?\s*$/;
  const cdMarkerRe = /^\s*#\s*\((\d+\.\d+)\)\s*MARKER\s*#?(\d*):\s*(.*?)(?:\s*\([^)]*\))?\s*$/;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < 10) {
      const s = line.trim();
      if (s.startsWith("date ")) {
        meta.format = "Vector ASC";
        meta.headerDate = s.slice(5).trim();
        continue;
      }
    }

    const mAscM = ascMarkerRe.exec(line);
    if (mAscM) {
      rawMarkers.push({ t: Number(mAscM[1]), index: Number(mAscM[2]) || rawMarkers.length + 1, label: mAscM[3] || "Marker" });
      continue;
    }

    const mCdM = cdMarkerRe.exec(line);
    if (mCdM) {
      rawMarkers.push({ t: Number(mCdM[1]), index: Number(mCdM[2]) || rawMarkers.length + 1, label: mCdM[3] || "Marker" });
      continue;
    }

    const mAscFd = ascFdRe.exec(line);
    if (mAscFd) {
      meta.format = "Vector ASC (CAN-FD)";
      meta.hasFd = true;
      meta.fdCount++;
      const t = Number(mAscFd[1]);
      const ch = Number(mAscFd[2]);
      const cid = parseInt(mAscFd[3].replace(/[xX]$/, ""), 16);
      const brs = Number(mAscFd[4]) !== 0;
      const esi = Number(mAscFd[5]) !== 0;
      const dataLen = Number(mAscFd[7]);
      const hexBytes = mAscFd[8].trim().split(/\s+/).filter(Boolean).slice(0, dataLen);
      const data = new Uint8Array(hexBytes.length);
      for (let j = 0; j < hexBytes.length; j++) data[j] = parseInt(hexBytes[j], 16);
      frames.push({ t, ch, canId: cid, dlc: data.length, data, fdf: true, brs, esi });
      continue;
    }

    const mAsc = ascRe.exec(line);
    if (mAsc) {
      if (meta.format === "unknown") meta.format = "Vector ASC";
      meta.classicCount++;
      const t = Number(mAsc[1]);
      const ch = Number(mAsc[2]);
      const cid = parseInt(mAsc[3].replace(/[xX]$/, ""), 16);
      const dlc = Number(mAsc[4]);
      const hexBytes = mAsc[5].trim().split(/\s+/).slice(0, dlc);
      const data = new Uint8Array(hexBytes.length);
      for (let j = 0; j < hexBytes.length; j++) data[j] = parseInt(hexBytes[j], 16);
      frames.push({ t, ch, canId: cid, dlc: data.length, data, fdf: false, brs: false, esi: false });
      continue;
    }

    const mCdFd = candumpFdRe.exec(line);
    if (mCdFd) {
      meta.format = "candump (CAN-FD)";
      meta.hasFd = true;
      meta.fdCount++;
      const t = Number(mCdFd[1]);
      const cid = parseInt(mCdFd[3], 16);
      const flags = parseInt(mCdFd[4], 16);
      const hex = mCdFd[5];
      const dlc = Math.floor(hex.length / 2);
      const data = new Uint8Array(dlc);
      for (let j = 0; j < dlc; j++) data[j] = parseInt(hex.slice(j * 2, j * 2 + 2), 16);
      frames.push({ t, ch: 1, canId: cid, dlc, data, fdf: true, brs: (flags & 1) !== 0, esi: (flags & 2) !== 0 });
      continue;
    }

    const mCd = candumpRe.exec(line);
    if (mCd) {
      if (meta.format === "unknown") meta.format = "candump";
      meta.classicCount++;
      const t = Number(mCd[1]);
      const cid = parseInt(mCd[3], 16);
      const hex = mCd[4];
      if (hex.startsWith("R")) {
        frames.push({ t, ch: 1, canId: cid, dlc: 0, data: new Uint8Array(0), fdf: false, brs: false, esi: false, rtr: true });
      } else {
        const dlc = Math.floor(hex.length / 2);
        const data = new Uint8Array(dlc);
        for (let j = 0; j < dlc; j++) data[j] = parseInt(hex.slice(j * 2, j * 2 + 2), 16);
        frames.push({ t, ch: 1, canId: cid, dlc, data, fdf: false, brs: false, esi: false });
      }
    }
  }

  for (let i = 1; i < frames.length; i++) {
    if (frames[i].t < frames[i - 1].t) meta.negativeDtCount++;
  }

  if (frames.length > 0) {
    frames.sort((a, b) => a.t - b.t);
    meta.rawTStart = frames[0].t;
    meta.rawTEnd = frames[frames.length - 1].t;
    if (meta.format.startsWith("candump")) {
      const t0 = frames[0].t;
      for (const fr of frames) fr.t -= t0;
      for (const mk of rawMarkers) mk.t -= t0;
    }
  }
  meta.markers = rawMarkers;

  const byId = new Map();
  for (const fr of frames) {
    if (!byId.has(fr.canId)) byId.set(fr.canId, []);
    byId.get(fr.canId).push(fr);
  }

  const tStart = frames.length ? frames[0].t : 0;
  const tEnd = frames.length ? frames[frames.length - 1].t : 0;

  return {
    frames,
    byId,
    tStart,
    tEnd,
    duration: tEnd - tStart,
    meta,
  };
}

export function extractSignal(data, sig) {
  let val = 0n;
  const len = sig.length;
  if (len <= 0 || len > 53) {
    // Up to 53 bits fits cleanly in IEEE-754 float; handle up to 64 bits with BigInt
  }

  if (sig.endian === "big") {
    let bitPos = sig.start;
    for (let i = 0; i < len; i++) {
      const byteIdx = Math.floor(bitPos / 8);
      const bitIdx = bitPos % 8;
      const bit = byteIdx < data.length ? (data[byteIdx] >> bitIdx) & 1 : 0;
      val = (val << 1n) | BigInt(bit);
      if (bitIdx === 0) bitPos = (byteIdx + 1) * 8 + 7;
      else bitPos -= 1;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const bp = sig.start + i;
      const byteIdx = Math.floor(bp / 8);
      const bitIdx = bp % 8;
      const bit = byteIdx < data.length ? (data[byteIdx] >> bitIdx) & 1 : 0;
      val |= BigInt(bit) << BigInt(i);
    }
  }

  if (sig.signed && len > 0 && (val & (1n << BigInt(len - 1))) !== 0n) {
    val -= 1n << BigInt(len);
  }

  const raw = Number(val);
  const phys = Math.round((raw * sig.scale + sig.offset) * 1e6) / 1e6;
  return { raw, phys };
}

export function crc8(data, poly, init, xorOut) {
  let c = init & 0xff;
  for (let i = 0; i < data.length; i++) {
    c ^= data[i];
    for (let b = 0; b < 8; b++) {
      c = (c & 0x80) !== 0 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
    }
  }
  return (c ^ xorOut) & 0xff;
}

export function detectCounterNibbles(framesForId) {
  if (framesForId.length < 4) return [];
  const dlc = framesForId[0].dlc;
  const candidates = [];

  for (let bi = 0; bi < dlc; bi++) {
    for (const half of ["hi", "lo"]) {
      let transitions = 0;
      let plusOne = 0;
      const seen = new Set();
      for (let i = 0; i < framesForId.length; i++) {
        const d = framesForId[i].data;
        if (d.length <= bi) continue;
        const v = half === "hi" ? (d[bi] >> 4) & 0x0f : d[bi] & 0x0f;
        seen.add(v);
        if (i > 0 && framesForId[i - 1].data.length > bi) {
          const prev = half === "hi" ? (framesForId[i - 1].data[bi] >> 4) & 0x0f : framesForId[i - 1].data[bi] & 0x0f;
          if (v !== prev) {
            transitions++;
            if (((prev + 1) & 0x0f) === v) plusOne++;
          }
        }
      }
      if (transitions >= 3 && seen.size >= 4 && plusOne / transitions >= 0.8) {
        candidates.push({ byteIdx: bi, nibble: half, unique: seen.size, matchRatio: plusOne / transitions });
      }
    }
  }
  return candidates;
}

export function detectE2E(framesForId) {
  if (framesForId.length < 3) return null;
  const dlc = framesForId[0].dlc;
  if (dlc < 2) return null;

  // Check which bytes actually vary across frames
  const varyBytes = new Set();
  for (let bi = 0; bi < dlc; bi++) {
    const first = framesForId[0].data[bi];
    for (let i = 1; i < framesForId.length; i++) {
      if (framesForId[i].data[bi] !== first) {
        varyBytes.add(bi);
        break;
      }
    }
  }
  if (varyBytes.size < 2) return null;

  const counters = detectCounterNibbles(framesForId);
  const counterBytes = new Set(counters.map((c) => c.byteIdx));

  const crcPositions = Array.from(new Set([0, dlc - 1, 1])).filter((p) => p < dlc && varyBytes.has(p));
  const algos = [
    { name: "CRC-8 SAE-J1850", poly: 0x1d, init: 0xff, xorBase: 0xff },
    { name: "CRC-8 AUTOSAR 2F", poly: 0x2f, init: 0xff, xorBase: 0xff },
    { name: "CRC-8 ATM 07", poly: 0x07, init: 0x00, xorBase: 0x00 },
  ];

  // Try candidate CRC positions that are NOT solely the counter nibble
  for (const pos of crcPositions) {
    // Avoid false positive when pos holds constant payload while another byte is the true CRC
    const nonCounterVary = Array.from(varyBytes).filter((b) => b !== pos && !counterBytes.has(b));
    // Note: if only CRC and Counter vary, nonCounterVary is empty, which is normal for idle frames!
    // But if pos is a counter byte and another byte varies with no counter pattern, skip pos if another position matches.
    for (const algo of algos) {
      const diffs = new Set();
      for (const fr of framesForId) {
        const d = fr.data;
        if (d.length <= pos) continue;
        const payload = new Uint8Array(d.length - 1);
        let k = 0;
        for (let i = 0; i < d.length; i++) {
          if (i !== pos) payload[k++] = d[i];
        }
        const c = crc8(payload, algo.poly, algo.init, algo.xorBase);
        diffs.add(c ^ d[pos]);
        if (diffs.size > 1) break;
      }

      if (diffs.size === 1) {
        const xorExtra = Array.from(diffs)[0];
        // Make sure d[pos] itself actually has >= 4 unique values (avoid false match on static byte)
        const crcVals = new Set(framesForId.map((f) => f.data[pos]));
        if (crcVals.size < 3) continue;

        return {
          detected: true,
          algorithm: algo.name,
          poly: algo.poly,
          init: algo.init,
          xorOut: algo.xorBase ^ xorExtra,
          dataIdXor: xorExtra,
          crcByte: pos,
          validCount: framesForId.length,
          totalCount: framesForId.length,
          counters,
          note: nonCounterVary.length === 0 ? "Payload constant aside from E2E" : "Dynamic payload + E2E verified",
        };
      }
    }
  }

  // Fallback: report detected rolling counter even if CRC poly differs
  if (counters.length > 0) {
    const guessCrcByte = counters[0].byteIdx === 1 && varyBytes.has(0) ? 0 : null;
    return {
      detected: false,
      algorithm: guessCrcByte !== null ? "Unknown CRC-8 (byte 0 varies with counter)" : "Counter only",
      crcByte: guessCrcByte,
      counters,
      validCount: 0,
      totalCount: framesForId.length,
    };
  }

  return null;
}

export function analyzeIdProfile(framesForId, duration) {
  const n = framesForId.length;
  const dlc = Math.max(...framesForId.map((f) => f.data.length), 0);
  const hz = duration > 0 ? n / duration : 0;
  const hasFd = framesForId.some((f) => f.fdf);

  const varyBytes = [];
  const bitStats = Array.from({ length: Math.max(1, dlc) }, () => Array(8).fill("0")); // "0", "1", "T" (toggling)

  for (let bi = 0; bi < dlc; bi++) {
    let seen0 = 0;
    let seen1 = 0;
    const byteVals = new Set();
    for (const fr of framesForId) {
      if (fr.data.length <= bi) continue;
      const b = fr.data[bi];
      byteVals.add(b);
      for (let bit = 0; bit < 8; bit++) {
        if ((b >> bit) & 1) seen1 |= 1 << bit;
        else seen0 |= 1 << bit;
      }
    }
    if (byteVals.size > 1) varyBytes.push(bi);
    for (let bit = 0; bit < 8; bit++) {
      const has0 = (seen0 >> bit) & 1;
      const has1 = (seen1 >> bit) & 1;
      bitStats[bi][bit] = has0 && has1 ? "T" : has1 ? "1" : "0";
    }
  }

  const firstData = framesForId[0].data;
  const lastData = framesForId[n - 1].data;
  const allZero = framesForId.every((f) => f.data.every((b) => b === 0));
  const e2e = detectE2E(framesForId);

  // Check if anything besides E2E CRC/counter varies
  const nonE2eVary = varyBytes.filter((bi) => {
    if (!e2e) return true;
    if (bi === e2e.crcByte) return false;
    // Check if ONLY the counter nibble varies in this byte
    const ctr = e2e.counters?.find((c) => c.byteIdx === bi);
    if (ctr) {
      const otherMask = ctr.nibble === "hi" ? 0x0f : 0xf0;
      const otherVals = new Set(framesForId.map((f) => f.data[bi] & otherMask));
      return otherVals.size > 1;
    }
    return true;
  });

  // Printable ASCII preview if >=3 printable chars
  const ascii = Array.from(firstData)
    .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
    .join("");

  return {
    count: n,
    hz,
    dlc,
    hasFd,
    varyBytes,
    nonE2eVary,
    bitStats,
    firstData,
    lastData,
    allZero,
    e2e,
    ascii,
  };
}

export function formatHex(data) {
  return Array.from(data)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");
}

export function getSignalBitPositions(sig, dlc = 64) {
  const bits = [];
  if (sig.endian === "big") {
    let bitPos = sig.start;
    for (let i = 0; i < sig.length; i++) {
      const byteIdx = Math.floor(bitPos / 8);
      const bitIdx = bitPos % 8;
      if (byteIdx < dlc) bits.push(bitPos);
      if (bitIdx === 0) bitPos = (byteIdx + 1) * 8 + 7;
      else bitPos -= 1;
    }
  } else {
    for (let i = 0; i < sig.length; i++) {
      const bp = sig.start + i;
      if (Math.floor(bp / 8) < dlc) bits.push(bp);
    }
  }
  return bits;
}

export function serializeMessageDBC(msg) {
  let out = `BO_ ${msg.canId} ${msg.name}: ${msg.dlc} ${msg.txNode || "Vector__XXX"}\n`;
  for (const s of msg.signals) {
    const endChar = s.endian === "big" ? "0" : "1";
    const signChar = s.signed ? "-" : "+";
    const mn = Number.isFinite(s.min) ? s.min : 0;
    const mx = Number.isFinite(s.max) ? s.max : 0;
    const rx = s.receivers || "Vector__XXX";
    out += ` SG_ ${s.name} : ${s.start}|${s.length}@${endChar}${signChar} (${s.scale},${s.offset}) [${mn}|${mx}] "${s.unit || ""}" ${rx}\n`;
  }
  if (msg.comment) {
    out += `CM_ BO_ ${msg.canId} "${msg.comment.replace(/"/g, "'")}";\n`;
  }
  for (const s of msg.signals) {
    const c = s.comment || msg.signalComments?.[s.name];
    if (c) out += `CM_ SG_ ${msg.canId} ${s.name} "${c.replace(/"/g, "'")}";\n`;
  }
  for (const s of msg.signals) {
    const vmap = msg.values?.[s.name];
    if (vmap && Object.keys(vmap).length > 0) {
      const pairs = Object.keys(vmap)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => `${k} "${String(vmap[k]).replace(/"/g, "'")}"`)
        .join(" ");
      out += `VAL_ ${msg.canId} ${s.name} ${pairs} ;\n`;
    }
  }
  return out;
}

export function serializeFullDBC(dbcMap, dbcMeta = {}) {
  const version = dbcMeta?.version || "XCB_CUSTOM";
  const nodeSet = new Set(dbcMeta?.nodes || []);
  for (const m of dbcMap.values()) {
    if (m.txNode && m.txNode !== "Vector__XXX") nodeSet.add(m.txNode);
  }
  const nodesStr = nodeSet.size > 0 ? Array.from(nodeSet).join(" ") : "Vector__XXX";

  let out = `VERSION "${version}"\n\n`;
  out += `NS_ :\n\tNS_DESC_\n\tCM_\n\tBA_DEF_\n\tBA_\n\tVAL_\n\tCAT_DEF_\n\tCAT_\n\tFILTER\n\tBA_DEF_DEF_\n\tEV_DATA_\n\tENVVAR_DATA_\n\tSGTYPE_\n\tSGTYPE_VAL_\n\tBA_DEF_SGTYPE_\n\tBA_SGTYPE_\n\tSIG_TYPE_REF_\n\tVAL_TABLE_\n\tSIG_GROUP_\n\tSIG_VALTYPE_\n\tSIGTYPE_VALTYPE_\n\tBO_TX_BU_\n\tBA_DEF_REL_\n\tBA_REL_\n\tBA_DEF_DEF_REL_\n\tBU_SG_REL_\n\tBU_EV_REL_\n\tBU_BO_REL_\n\tSG_MUL_VAL_\n\n`;
  out += `BS_:\n\nBU_: ${nodesStr}\n\n`;

  const msgs = Array.from(dbcMap.values()).sort((a, b) => a.canId - b.canId);
  for (const m of msgs) {
    out += `BO_ ${m.canId} ${m.name}: ${m.dlc} ${m.txNode || "Vector__XXX"}\n`;
    for (const s of m.signals) {
      const endChar = s.endian === "big" ? "0" : "1";
      const signChar = s.signed ? "-" : "+";
      const mn = Number.isFinite(s.min) ? s.min : 0;
      const mx = Number.isFinite(s.max) ? s.max : 0;
      const rx = s.receivers || "Vector__XXX";
      out += ` SG_ ${s.name} : ${s.start}|${s.length}@${endChar}${signChar} (${s.scale},${s.offset}) [${mn}|${mx}] "${s.unit || ""}" ${rx}\n`;
    }
    out += "\n";
  }

  if (dbcMeta?.fileComment) {
    out += `CM_ "${dbcMeta.fileComment.replace(/"/g, "'")}";\n`;
  }
  for (const m of msgs) {
    if (m.comment) {
      out += `CM_ BO_ ${m.canId} "${m.comment.replace(/"/g, "'")}";\n`;
    }
    for (const s of m.signals) {
      const c = s.comment || m.signalComments?.[s.name];
      if (c) out += `CM_ SG_ ${m.canId} ${s.name} "${c.replace(/"/g, "'")}";\n`;
    }
  }
  out += "\n";
  for (const m of msgs) {
    for (const s of m.signals) {
      const vmap = m.values?.[s.name];
      if (vmap && Object.keys(vmap).length > 0) {
        const pairs = Object.keys(vmap)
          .sort((a, b) => Number(a) - Number(b))
          .map((k) => `${k} "${String(vmap[k]).replace(/"/g, "'")}"`)
          .join(" ");
        out += `VAL_ ${m.canId} ${s.name} ${pairs} ;\n`;
      }
    }
  }
  return out;
}

export function buildCustomSignalDbcSnippet(canId, dlc, sig) {
  const hex = canId.toString(16).toUpperCase().padStart(3, "0");
  const endChar = sig.endian === "big" ? "0" : "1";
  const signChar = sig.signed ? "-" : "+";
  const minVal = sig.signed ? -(1 << (sig.length - 1)) * sig.scale + sig.offset : sig.offset;
  const maxVal = sig.signed
    ? ((1 << (sig.length - 1)) - 1) * sig.scale + sig.offset
    : (Math.pow(2, sig.length) - 1) * sig.scale + sig.offset;
  return (
    `BO_ ${canId} XCB_${hex}_Discovered: ${dlc} Vector__XXX\n` +
    ` SG_ ${sig.name} : ${sig.start}|${sig.length}@${endChar}${signChar} (${sig.scale},${sig.offset}) [${Number(minVal.toFixed(4))}|${Number(maxVal.toFixed(4))}] "${sig.unit}" MMI\n`
  );
}

export function mergeCustomSignalsIntoDbc(baseDbcText, customSignalsById, byId) {
  let out = baseDbcText ? baseDbcText.trimEnd() + "\n\n" : 'VERSION "XCB_CUSTOM"\n\nBS_:\n\nBU_: MMI\n\n';
  const existingBoIds = new Set();
  const re = /^BO_\s+(\d+)\s+/gm;
  let m;
  while ((m = re.exec(out)) !== null) existingBoIds.add(Number(m[1]));

  for (const [canId, sigs] of customSignalsById.entries()) {
    if (!sigs.length) continue;
    const dlc = byId.get(canId)?.[0]?.dlc || 8;
    const hex = canId.toString(16).toUpperCase().padStart(3, "0");
    if (!existingBoIds.has(canId)) {
      out += `BO_ ${canId} XCB_${hex}_Discovered: ${dlc} Vector__XXX\n`;
      for (const s of sigs) {
        const endChar = s.endian === "big" ? "0" : "1";
        const signChar = s.signed ? "-" : "+";
        out += ` SG_ ${s.name} : ${s.start}|${s.length}@${endChar}${signChar} (${s.scale},${s.offset}) [0|0] "${s.unit}" MMI\n`;
      }
      out += "\n";
    } else {
      // Append under existing BO_ block
      const boRegex = new RegExp(`(^BO_\\s+${canId}\\s+[^\\n]*\\n(?:\\s*SG_[^\\n]*\\n)*)`, "m");
      let sgLines = "";
      for (const s of sigs) {
        const endChar = s.endian === "big" ? "0" : "1";
        const signChar = s.signed ? "-" : "+";
        sgLines += ` SG_ ${s.name} : ${s.start}|${s.length}@${endChar}${signChar} (${s.scale},${s.offset}) [0|0] "${s.unit}" MMI\n`;
      }
      out = out.replace(boRegex, `$1${sgLines}`);
    }
  }
  return out;
}
