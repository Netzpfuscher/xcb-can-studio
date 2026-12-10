"use strict";

/**
 * Faithful JavaScript port of DDT4all's ECU data decoder/encoder
 * (`ddt4all/core/ecu/ecu_data.py` and `data_item.py`).
 *
 * DDT4all layout files describe each value as a bit field inside the raw UDS
 * response.  The exact big/little endian, bit offset, scaling, signedness,
 * value-list and ASCII semantics must match DDT4all or the rendered layout
 * would show meaningless values.
 */

function cleanHex(value) {
  const text = String(value || "").replace(/0x/gi, "").replace(/[^0-9a-fA-F]/g, "");
  return text.toUpperCase();
}

function isHex(value) {
  return typeof value === "string" && value.length > 0 && /^[0-9a-fA-F]+$/.test(value.replace(/^0x/i, ""));
}

function findKey(obj, name) {
  if (!obj || name === undefined || name === null) return null;
  if (Object.prototype.hasOwnProperty.call(obj, name)) return name;
  const target = String(name).toLowerCase();
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === target) return key;
  }
  return null;
}

function itemEndian(dataItem) {
  return dataItem && typeof dataItem.endian === "string" ? dataItem.endian : "";
}

function isLittleEndian(ecuEndian, dataItem) {
  let little = String(ecuEndian || "").toLowerCase() === "little";
  const endian = itemEndian(dataItem);
  if (endian.toLowerCase() === "little") little = true;
  if (endian.toLowerCase() === "big") little = false;
  return little;
}

const POW5 = new Map();
function pow5(n) {
  if (!POW5.has(n)) POW5.set(n, 5n ** BigInt(n));
  return POW5.get(n);
}

/**
 * Exact round-half-to-even fixed-point formatting of an IEEE-754 double.
 * Mirrors Python's `"%.Nf" % value`, which DDT4all uses for scaled values.
 * `Number.prototype.toFixed` rounds half away from zero and `Intl` first
 * rounds to a shortest decimal string, so neither matches Python here.
 */
function formatFixedPython(value, decimals) {
  if (!Number.isFinite(value)) return String(value);
  const negative = value < 0 || Object.is(value, -0);
  const abs = Math.abs(value);
  if (abs === 0) return `${negative ? "-" : ""}${(0).toFixed(decimals)}`;

  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, abs, false);
  const high = view.getUint32(0, false);
  const low = view.getUint32(4, false);
  const expBits = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0x000fffff) << 32n) | BigInt(low);
  let exponent;
  if (expBits === 0) {
    exponent = -1074;
  } else {
    mantissa |= 1n << 52n;
    exponent = expBits - 1023 - 52;
  }

  const e2 = exponent + decimals;
  const numerator = mantissa * pow5(decimals);
  let rounded;
  if (e2 >= 0) {
    rounded = numerator << BigInt(e2);
  } else {
    const shift = BigInt(-e2);
    const divisor = 1n << shift;
    const q = numerator / divisor;
    const r = numerator % divisor;
    const half = 1n << (shift - 1n);
    if (r > half) rounded = q + 1n;
    else if (r < half) rounded = q;
    else rounded = q % 2n === 0n ? q : q + 1n;
  }

  let text = rounded.toString();
  if (decimals > 0) {
    text = text.padStart(decimals + 1, "0");
    text = `${text.slice(0, -decimals)}.${text.slice(-decimals)}`;
  }
  return negative ? `-${text}` : text;
}

function signedNumber(value, bytesCount) {
  if (bytesCount === 1) {
    return value > 0x7f ? value - 0x100 : value;
  }
  if (bytesCount === 2) {
    return value > 0x7fff ? value - 0x10000 : value;
  }
  return value;
}

function reverseBytePairs(hex) {
  const even = hex.length % 2 === 0 ? hex : `${hex}0`;
  const out = [];
  for (let i = 0; i < even.length; i += 2) out.push(even.slice(i, i + 2));
  return out.reverse().join("");
}

/**
 * Decode a single data item from a raw UDS response PDU.
 * Returns null when the response is too short / not hex (DDT4all returns None).
 */
function decodeValue(dataDef, dataItem, responseHex, ecuEndian) {
  if (!dataDef || !dataItem) return null;

  const bits = Math.max(0, Number(dataDef.bitscount ?? 8));
  const bytesCount = Math.max(0, Number(dataDef.bytescount ?? 1));
  const startByte = Number(dataItem.firstbyte ?? 0);
  const startBit = Number(dataItem.bitoffset ?? 0);
  const dataByteLen = Math.ceil(bits / 8);
  const requiredBytes = Math.ceil((bits + startBit) / 8);

  const response = cleanHex(responseHex);
  if (!response || response.length % 2 !== 0) return null;
  const responseBytes = [];
  for (let i = 0; i < response.length; i += 2) responseBytes.push(parseInt(response.slice(i, i + 2), 16));

  const sb = startByte - 1;
  if (sb < 0 || sb + requiredBytes > responseBytes.length) return null;

  let rawHex;
  if (isLittleEndian(ecuEndian, dataItem)) {
    const chunk = response.slice(sb * 2, (sb + requiredBytes) * 2);
    if (!chunk) return null;
    const raw = BigInt(`0x${chunk}`);
    const mask = (1n << BigInt(bits)) - 1n;
    const value = (raw >> BigInt(startBit)) & mask;
    rawHex = reverseBytePairs(value.toString(16).padStart(dataByteLen * 2, "0"));
  } else {
    let bitsText = "";
    for (const b of responseBytes.slice(sb, sb + requiredBytes)) {
      bitsText += b.toString(2).padStart(8, "0");
    }
    const slice = bitsText.slice(startBit, startBit + bits);
    if (!slice) return null;
    rawHex = BigInt(`0b${slice}`).toString(16);
  }
  rawHex = rawHex.padStart(dataByteLen * 2, "0");

  if (dataDef.bytesascii) {
    const buf = Buffer.from(rawHex, "hex");
    return {
      display: buf.toString("utf8").replace(/\uFFFD/g, ""),
      rawHex,
      unit: dataDef.unit || "",
      matchedList: null,
    };
  }

  if (!dataDef.scaled) {
    let value = BigInt(`0x${rawHex || "0"}`);
    if (dataDef.signed) {
      const signed = signedNumber(Number(value), bytesCount);
      if (Number.isSafeInteger(signed)) value = BigInt(signed);
    }
    const listKey = String(value);
    if (dataDef.lists && Object.prototype.hasOwnProperty.call(dataDef.lists, listKey)) {
      return {
        display: String(dataDef.lists[listKey]),
        rawHex,
        unit: dataDef.unit || "",
        matchedList: String(dataDef.lists[listKey]),
      };
    }
    // DDT4all returns the raw (unscaled) hex string, not the signed value.
    return {
      display: rawHex,
      rawHex,
      unit: dataDef.unit || "",
      matchedList: null,
    };
  }

  let value = Number(BigInt(`0x${rawHex || "0"}`));
  if (dataDef.signed) value = signedNumber(value, bytesCount);

  const divideBy = Number(dataDef.divideby ?? 1);
  if (divideBy === 0) return null;
  const step = Number(dataDef.step ?? 1);
  const offset = Number(dataDef.offset ?? 0);
  let result = (value * step + offset) / divideBy;

  const format = typeof dataDef.format === "string" ? dataDef.format : "";
  let display;
  if (format.includes(".")) {
    const decimals = format.split(".")[1].length;
    display = formatFixedPython(result, decimals);
  } else if (Number.isFinite(result) && Math.trunc(result) === result) {
    // Python prints str(int(res)), i.e. the exact integer represented by the
    // IEEE-754 double. BigInt() gives us that exact value; String(number) may
    // choose a shorter decimal that round-trips to the same double.
    display = BigInt(result).toString();
  } else {
    display = String(result);
  }

  return {
    display,
    rawHex,
    unit: dataDef.unit || "",
    matchedList: null,
  };
}

function ensureByteList(bytesList, startByte, count) {
  for (let i = 0; i < count; i++) {
    if (startByte + i >= bytesList.length) {
      throw new Error(`Request is too short to contain data at byte ${startByte + i + 1}`);
    }
    if (!/^[0-9a-fA-F]{2}$/.test(bytesList[startByte + i])) {
      throw new Error(`Invalid request byte at position ${startByte + i + 1}`);
    }
  }
}

/**
 * Encode a user-provided value into the request byte list (DDT4all setValue).
 * Mutates and returns `bytesList` (array of 2-character hex strings).
 */
function encodeValue(dataDef, dataItem, inputValue, bytesList, ecuEndian) {
  if (!dataDef || !dataItem) throw new Error("Missing data definition for write parameter");

  const bits = Math.max(0, Number(dataDef.bitscount ?? 8));
  const bytesCount = Math.max(0, Number(dataDef.bytescount ?? 1));
  const startByte = Number(dataItem.firstbyte ?? 0) - 1;
  const startBit = Number(dataItem.bitoffset ?? 0);
  const little = isLittleEndian(ecuEndian, dataItem);

  let value = inputValue;
  if (dataDef.bytesascii) {
    let text = String(value);
    if (bytesCount > text.length) text = text.padEnd(bytesCount, " ");
    if (bytesCount < text.length) text = text.slice(0, bytesCount);
    let asciiHex = "";
    for (let i = 0; i < bytesCount; i++) {
      asciiHex += (text.charCodeAt(i) & 0xff).toString(16).toUpperCase().padStart(2, "0");
    }
    value = asciiHex;
  }

  let numeric;
  if (dataDef.scaled) {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`Invalid scaled value "${value}"`);
    const divideBy = Number(dataDef.divideby ?? 1);
    const step = Number(dataDef.step ?? 1);
    const offset = Number(dataDef.offset ?? 0);
    if (step === 0) throw new Error("Data definition has step=0");
    numeric = BigInt(Math.trunc((number * divideBy - offset) / step));
  } else {
    if (Array.isArray(value)) {
      if (!value.every((byte) => /^[0-9a-fA-F]{2}$/.test(byte))) {
        throw new Error("Invalid byte array value");
      }
      numeric = BigInt(`0x${value.join("")}`);
    } else if (typeof value === "bigint") {
      numeric = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Invalid numeric value");
      numeric = BigInt(Math.trunc(value));
    } else {
      const text = String(value).replace(/^0x/i, "");
      if (!/^[0-9a-fA-F]+$/.test(text)) throw new Error(`Invalid hex value "${value}"`);
      numeric = BigInt(`0x${text}`);
    }
  }

  if (numeric < 0n) throw new Error("Negative values are not supported for this data item");
  const valueBits = numeric.toString(2).padStart(bits, "0");
  if (valueBits.length > bits && numeric >= 1n << BigInt(bits)) {
    throw new Error(`Value ${numeric} does not fit in ${bits} bit(s)`);
  }

  const requiredBytes = Math.ceil((bits + startBit) / 8);
  ensureByteList(bytesList, startByte, requiredBytes);

  const requestBits = [];
  for (let i = 0; i < requiredBytes; i++) {
    const b = parseInt(bytesList[startByte + i], 16);
    requestBits.push(...b.toString(2).padStart(8, "0").split(""));
  }

  const assign = (index, char) => {
    if (index < 0 || index >= requestBits.length) throw new Error("Bit field exceeds request length");
    requestBits[index] = char;
  };

  if (little) {
    let remaining = bits;
    let count = 0;
    let lastBit = 8 - startBit;
    let firstBit = lastBit - bits;
    if (firstBit < 0) firstBit = 0;
    for (let i = firstBit; i < lastBit; i++) assign(i, valueBits[count++]);
    remaining -= count;

    let currentByte = 1;
    while (remaining >= 8) {
      for (let i = 0; i < 8; i++) assign(currentByte * 8 + i, valueBits[count++]);
      remaining -= 8;
      currentByte++;
    }

    if (remaining > 0) {
      lastBit = 8;
      firstBit = lastBit - remaining;
      for (let i = firstBit; i < lastBit; i++) assign(currentByte * 8 + i, valueBits[count++]);
    }
  } else {
    for (let i = 0; i < bits; i++) assign(i + startBit, valueBits[i]);
  }

  for (let i = 0; i < requiredBytes; i++) {
    const byteBits = requestBits.slice(i * 8, i * 8 + 8).join("");
    bytesList[startByte + i] = parseInt(byteBits, 2).toString(16).toUpperCase().padStart(2, "0");
  }

  return bytesList;
}

function lookupListKey(dataDef, value) {
  const target = String(value);
  if (dataDef.items && Object.prototype.hasOwnProperty.call(dataDef.items, target)) {
    return dataDef.items[target];
  }
  if (dataDef.lists) {
    for (const [key, label] of Object.entries(dataDef.lists)) {
      if (String(label) === target) return key;
    }
  }
  return null;
}

function splitSentBytes(sentbytes) {
  const text = String(sentbytes || "").replace(/[^0-9a-fA-F]/g, "");
  if (!text) throw new Error("Request has no sent bytes");
  if (text.length % 2 !== 0) throw new Error(`Request sent bytes have an odd number of hex characters`);
  const bytes = [];
  for (let i = 0; i < text.length; i += 2) bytes.push(text.slice(i, i + 2).toUpperCase());
  return bytes;
}

/**
 * Build the raw UDS PDU for a DDT4all request, applying input values to the
 * request's `sendbyte_dataitems` (DDT4all EcuRequest.build_data_stream).
 */
function buildRequestPdu(request, inputValues, dataMap, ecuEndian) {
  if (!request || !request.sentbytes) throw new Error("Request has no sent bytes");
  const bytes = splitSentBytes(request.sentbytes);
  const values = inputValues && typeof inputValues === "object" ? inputValues : {};
  const sendItems = request.sendbyte_dataitems || {};

  for (const [name, dataItem] of Object.entries(sendItems)) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue;

    const dataKey = findKey(dataMap, name);
    if (!dataKey) throw new Error(`Missing data definition for write parameter "${name}"`);
    const dataDef = dataMap[dataKey];

    let value = values[name];
    const listKey = lookupListKey(dataDef, value);
    if (listKey !== null) {
      value = Number(listKey).toString(16).toUpperCase();
    }
    encodeValue(dataDef, dataItem, value, bytes, ecuEndian);
  }

  return Buffer.from(bytes.join(""), "hex");
}

/**
 * Decode all `receivebyte_dataitems` of a request from a raw UDS response.
 * Returns an object keyed by the request's data item name.
 */
function decodeRequestResponse(request, responseHex, dataMap, ecuEndian) {
  const out = {};
  if (!request) return out;
  const items = request.receivebyte_dataitems || {};
  for (const [name, dataItem] of Object.entries(items)) {
    const dataKey = findKey(dataMap, name);
    if (!dataKey) {
      out[name] = {
        invalid: true,
        display: null,
        unit: "",
        rawHex: null,
        error: `Missing data definition for "${name}"`,
      };
      continue;
    }
    try {
      const decoded = decodeValue(dataMap[dataKey], dataItem, responseHex, ecuEndian);
      if (!decoded) {
        out[name] = {
          invalid: true,
          display: null,
          unit: dataMap[dataKey].unit || "",
          rawHex: null,
          error: "Response too short or invalid",
        };
      } else {
        out[name] = {
          invalid: false,
          display: decoded.display,
          unit: decoded.unit,
          rawHex: decoded.rawHex,
          matchedList: decoded.matchedList,
        };
      }
    } catch (err) {
      out[name] = {
        invalid: true,
        display: null,
        unit: "",
        rawHex: null,
        error: err.message,
      };
    }
  }
  return out;
}

module.exports = {
  decodeValue,
  encodeValue,
  buildRequestPdu,
  decodeRequestResponse,
  lookupListKey,
  splitSentBytes,
  findKey,
  cleanHex,
  isHex,
};
