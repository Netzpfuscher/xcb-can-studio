"use strict";

/**
 * ECU identification / version matching, modelled on ddt4all's
 * EcuScanner.identify_new + EcuIdent.checkWith/checkApproximate.
 *
 * DDT4all first opens session 10 03 and reads:
 *   22 F1 A0  diagnostic version (one byte, decimal string)
 *   22 F1 8A  supplier name
 *   22 F1 94  software version
 *   22 F1 95  software version / variant
 *
 * An exact definition match requires the diagnostic version to be equal and
 * the definition's supplier/soft/version to be prefixes of the ECU values.
 * If only the supplier and soft version match, the definition with the
 * closest version is reported as an approximate match.
 */

function cleanText(value) {
  return Buffer.from(value || [])
    .toString("utf8")
    .replace(/\uFFFD/g, "")
    .replace(/\x00/g, "")
    .replace(/\xFF/g, "")
    .trim();
}

function didData(pdu, expectedDid) {
  if (!Buffer.isBuffer(pdu) || pdu.length < 4 || pdu[0] !== 0x62) return null;
  const did = (pdu[1] << 8) | pdu[2];
  if (expectedDid !== undefined && did !== expectedDid) return null;
  return pdu.subarray(3);
}

function parseIdentity({ diag, supplier, soft, version } = {}) {
  const diagData = didData(diag, 0xf1a0);
  if (!diagData || diagData.length < 1) return null;
  const supplierData = didData(supplier, 0xf18a);
  const softData = didData(soft, 0xf194);
  const versionData = didData(version, 0xf195);
  if (!supplierData || !softData || !versionData) return null;

  return {
    // DDT4all reads the diagnostic version byte as hex and stores its decimal
    // representation (e.g. 0x90 -> "144") for comparison with the database.
    diagVersion: String(Number.parseInt(diagData[0].toString(16), 16)),
    supplier: cleanText(supplierData),
    soft: cleanText(softData),
    version: cleanText(versionData),
    raw: {
      diag: diag.toString("hex").toUpperCase(),
      supplier: supplier.toString("hex").toUpperCase(),
      soft: soft.toString("hex").toUpperCase(),
      version: version.toString("hex").toUpperCase(),
    },
  };
}

// ddt4all's old 21 80 response has a fixed, compact layout instead of UDS DIDs.
function parseLegacyIdentity(pdu) {
  if (!Buffer.isBuffer(pdu) || pdu.length < 15) return null;
  let diagVersion;
  let supplier;
  let soft;
  let version;
  if (pdu.length >= 20) {
    diagVersion = String(pdu[7]);
    supplier = cleanText(pdu.subarray(8, 12));
    soft = pdu.subarray(16, 18).toString("hex").toUpperCase();
    version = pdu.subarray(18, 20).toString("hex").toUpperCase();
  } else {
    diagVersion = String(pdu[2]);
    supplier = cleanText(pdu.subarray(3, 7));
    soft = pdu.subarray(7, 11).toString("hex").toUpperCase();
    version = pdu.subarray(11, 15).toString("hex").toUpperCase();
  }
  return {
    diagVersion,
    supplier,
    soft,
    version,
    source: "legacy",
    raw: { pdu: pdu.toString("hex").toUpperCase() },
  };
}

function strip(value) {
  return String(value ?? "").replace(/\x00/g, "").trim();
}

function decimalVersion(value) {
  const text = strip(value);
  if (!text) return null;
  const num = Number.parseInt(text, 10);
  return Number.isFinite(num) ? num : text.toUpperCase();
}

function hexVersion(value) {
  const text = strip(value);
  if (!/^[0-9a-fA-F]+$/.test(text)) return null;
  return Number.parseInt(text, 16);
}

function isPrefix(real, definition) {
  const a = strip(real);
  const b = strip(definition);
  return b === "" || a.startsWith(b);
}

/**
 * Match a parsed identity against one or more DDT4all autoidents.
 * Returns the exact matches and the closest approximate match, if any.
 */
function matchAutoidents(autoidents, identity) {
  const result = { exact: [], approximate: null, approximateCandidates: [] };
  if (!identity || !identity.diagVersion) return result;

  const realDiag = decimalVersion(identity.diagVersion);
  const realSupplier = strip(identity.supplier);
  const realSoft = strip(identity.soft);
  const realVersion = strip(identity.version);
  const realVersionNum = hexVersion(realVersion);

  for (const auto of Array.isArray(autoidents) ? autoidents : []) {
    const definitionDiag = decimalVersion(auto?.diagnostic_version);
    const definitionSupplier = strip(auto.supplier_code);
    const definitionSoft = strip(auto.soft_version);

    // Exact match: diagnostic version, supplier, soft and version all agree
    // (definition fields are prefixes of the longer ECU strings).
    if (
      definitionDiag !== null &&
      String(definitionDiag) === String(realDiag) &&
      isPrefix(realSupplier, auto.supplier_code) &&
      isPrefix(realSoft, auto.soft_version) &&
      isPrefix(realVersion, auto.version)
    ) {
      result.exact.push({ ...auto, matchKind: "exact", delta: 0 });
      continue;
    }

    // Approximate fallback mirrors ddt4all's checkApproximate: it ignores the
    // diagnostic version and only requires supplier + soft to match exactly.
    // Choose the definition whose version number is closest to the ECU.
    if (definitionSupplier !== realSupplier || definitionSoft !== realSoft) continue;
    const definitionVersionNum = hexVersion(auto.version);
    const delta =
      definitionVersionNum === null || realVersionNum === null
        ? Number.MAX_SAFE_INTEGER
        : Math.abs(definitionVersionNum - realVersionNum);
    result.approximateCandidates.push({ ...auto, matchKind: "approximate", delta });
  }

  if (result.exact.length === 0 && result.approximateCandidates.length > 0) {
    result.approximateCandidates.sort((a, b) => a.delta - b.delta);
    result.approximate = result.approximateCandidates[0];
  }
  return result;
}

module.exports = {
  cleanText,
  parseIdentity,
  parseLegacyIdentity,
  matchAutoidents,
  decimalVersion,
  hexVersion,
};
