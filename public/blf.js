// Minimal browser-side Vector BLF reader. Supports CAN/CAN-FD messages and
// global markers, with uncompressed or zlib-compressed log containers.

function readSystemTime(view, offset) {
  const parts = [];
  for (let i = 0; i < 8; i++) parts.push(view.getUint16(offset + i * 2, true));
  return parts;
}

function systemTimeToUnix(parts) {
  if (!parts || !parts[0]) return 0;
  const [y, mo, _dow, d, h, mi, s, ms] = parts;
  return new Date(y, mo - 1, d, h, mi, s, ms).getTime() / 1000;
}

async function inflateBlob(bytes) {
  if (typeof DecompressionStream !== "function") throw new Error("BLF zlib decompression is not supported by this browser");
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findLobj(bytes, start) {
  for (let i = start; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x4c && bytes[i + 1] === 0x4f && bytes[i + 2] === 0x42 && bytes[i + 3] === 0x4a) return i;
  }
  return -1;
}

export async function parseBlf(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  if (bytes.length < 144 || String.fromCharCode(...bytes.subarray(0, 4)) !== "LOGG") {
    throw new Error("Not a BLF file (missing LOGG header)");
  }
  const headerSize = view.getUint32(4, true) || 144;
  const startTimestamp = systemTimeToUnix(readSystemTime(view, 40));
  let pos = headerSize;
  const chunks = [];
  const parseDirect = [];

  while (pos + 16 <= bytes.length) {
    if (String.fromCharCode(...bytes.subarray(pos, pos + 4)) !== "LOBJ") {
      const next = findLobj(bytes, pos);
      if (next < 0) break;
      pos = next;
      continue;
    }
    const objHeaderSize = view.getUint16(pos + 4, true);
    const objVersion = view.getUint16(pos + 6, true);
    const objSize = view.getUint32(pos + 8, true);
    const objType = view.getUint32(pos + 12, true);
    if (objSize < 16 || pos + objSize > bytes.length) break;
    const payload = bytes.subarray(pos + objHeaderSize, pos + objSize);
    if (objType === 10) {
      if (payload.length >= 16) {
        const payloadView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const method = payloadView.getUint16(0, true);
        const body = payload.subarray(16);
        if (method === 0) chunks.push(body);
        else if (method === 2) chunks.push(await inflateBlob(body));
      }
    } else {
      parseDirect.push({ objType, objVersion, objHeaderSize, payload, pos });
    }
    pos += objSize + (objSize % 4);
  }

  const frames = [];
  const rawMarkers = [];
  let markerIndex = 0;

  const addObject = (objType, objVersion, payload, timestamp) => {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    if (objType === 1 || objType === 86) {
      if (payload.length < 16) return;
      const channel = dv.getUint16(0, true);
      const flags = dv.getUint8(2);
      const dlc = Math.min(8, dv.getUint8(3));
      const canIdRaw = dv.getUint32(4, true);
      const data = payload.subarray(8, 8 + dlc);
      frames.push({
        t: timestamp,
        ch: channel,
        canId: canIdRaw & 0x1fffffff,
        dlc: data.length,
        data,
        fdf: false,
        brs: false,
        esi: false,
        rtr: Boolean(flags & 0x80),
      });
    } else if (objType === 100) {
      if (payload.length < 84) return;
      const channel = dv.getUint16(0, true);
      const flags = dv.getUint8(2);
      const canIdRaw = dv.getUint32(4, true);
      const fdFlags = dv.getUint8(13);
      const validBytes = Math.min(64, dv.getUint8(14));
      const data = payload.subarray(20, 20 + validBytes);
      frames.push({
        t: timestamp,
        ch: channel,
        canId: canIdRaw & 0x1fffffff,
        dlc: data.length,
        data,
        fdf: Boolean(fdFlags & 1),
        brs: Boolean(fdFlags & 2),
        esi: Boolean(fdFlags & 4),
        rtr: Boolean(flags & 0x80),
      });
    } else if (objType === 96) {
      if (payload.length < 40) return;
      const groupLen = dv.getUint32(16, true);
      const markerLen = dv.getUint32(20, true);
      const descLen = dv.getUint32(24, true);
      const start = 40;
      const decode = (a, b) => new TextDecoder().decode(payload.subarray(a, b));
      const group = decode(start, start + groupLen);
      const marker = decode(start + groupLen, start + groupLen + markerLen);
      const desc = decode(start + groupLen + markerLen, start + groupLen + markerLen + descLen);
      markerIndex++;
      rawMarkers.push({ t: timestamp, index: markerIndex, label: desc || group || marker || "Marker" });
    }
  };

  // Concatenate decompressed container bodies. BLF objects may span container
  // boundaries, so the object stream must be parsed as one contiguous buffer.
  if (chunks.length) {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const combined = new Uint8Array(total);
    let off = 0;
    for (const chunk of chunks) {
      combined.set(chunk, off);
      off += chunk.length;
    }
    let p = 0;
    const cv = new DataView(combined.buffer);
    while (p + 16 <= combined.length) {
      if (String.fromCharCode(...combined.subarray(p, p + 4)) !== "LOBJ") {
        const next = findLobj(combined, p);
        if (next < 0) break;
        p = next;
        continue;
      }
      const objHeaderSize = cv.getUint16(p + 4, true);
      const objVersion = cv.getUint16(p + 6, true);
      const objSize = cv.getUint32(p + 8, true);
      const objType = cv.getUint32(p + 12, true);
      if (objSize < 16 || p + objSize > combined.length) break;
      const flags = cv.getUint32(p + 16, true);
      const timestampNs = Number(cv.getBigUint64(p + 24, true));
      const timestamp = startTimestamp + timestampNs * (flags === 1 ? 1e-5 : 1e-9);
      addObject(objType, objVersion, combined.subarray(p + objHeaderSize, p + objSize), timestamp);
      p += objSize + (objSize % 4);
    }
  }

  for (const direct of parseDirect) {
    const dv = new DataView(direct.payload.buffer, direct.payload.byteOffset, direct.payload.byteLength);
    // Direct top-level objects are not produced by our writer; skip safely.
    void dv;
  }

  frames.sort((a, b) => a.t - b.t);
  rawMarkers.sort((a, b) => a.t - b.t);
  const rawTStart = frames.length ? frames[0].t : startTimestamp;
  const rawTEnd = frames.length ? frames[frames.length - 1].t : 0;
  if (frames.length) {
    const t0 = frames[0].t;
    for (const fr of frames) fr.t -= t0;
    for (const mk of rawMarkers) mk.t -= t0;
  }
  const byId = new Map();
  for (const fr of frames) {
    if (!byId.has(fr.canId)) byId.set(fr.canId, []);
    byId.get(fr.canId).push(fr);
  }
  const tStart = frames.length ? frames[0].t : 0;
  const tEnd = frames.length ? frames[frames.length - 1].t : 0;
  const hasFd = frames.some((fr) => fr.fdf);
  return {
    frames,
    byId,
    tStart,
    tEnd,
    duration: tEnd - tStart,
    meta: {
      format: hasFd ? "BLF (CAN-FD)" : "BLF",
      headerDate: startTimestamp ? new Date(startTimestamp * 1000).toISOString() : "",
      hasFd,
      classicCount: frames.filter((fr) => !fr.fdf).length,
      fdCount: frames.filter((fr) => fr.fdf).length,
      negativeDtCount: 0,
      rawTStart,
      rawTEnd,
      markers: rawMarkers,
    },
  };
}
