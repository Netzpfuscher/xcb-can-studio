"use strict";

/**
 * ECU identification / version matching.
 *
 * Identification is read using the DDT4all DIDs:
 *   22 F1 A0  diagnostic version (one byte, decimal string)
 *   22 F1 8A  supplier name
 *   22 F1 94  software version
 *   22 F1 95  software version / variant
 *
 * Matching is based on pyren's weighted ECU search (`ecuSearch`/`minDist`):
 *   - wildcard ? and minimum distance
 *   - weighted sum, with the diagnostic version weighted x1000
 *   - project filtering, with an exact identity overriding it
 *
 * Unlike a strict prefix check this tolerates small supplier/soft/version
 * differences and `?` wildcards in the AutoIdent records while still ranking
 * an exact match first.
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

/**
 * pyren's minDist: compare two identification strings. Numeric/hex values
 * use their absolute numeric distance; otherwise compare matching characters,
 * with a `?` in the definition acting as a wildcard. There is no penalty for
 * one side simply being longer, which makes it tolerant of padded/truncated
 * supplier and version strings.
 */
function versionDistance(actual, definition) {
  const a = strip(actual);
  const b = strip(definition);
  if (a === b) return 0;

  if (/^[0-9a-fA-F]+$/.test(a) && /^[0-9a-fA-F]+$/.test(b)) {
    return Math.abs(Number.parseInt(a, 16) - Number.parseInt(b, 16));
  }

  let distance = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (b[i] === "?") continue;
    distance += Math.abs(a.charCodeAt(i) - b.charCodeAt(i));
  }
  return distance;
}

function weightedDistance(identity, auto) {
  const diag = versionDistance(identity.diagVersion, auto?.diagnostic_version);
  const supplier = versionDistance(identity.supplier, auto?.supplier_code);
  const soft = versionDistance(identity.soft, auto?.soft_version);
  const version = versionDistance(identity.version, auto?.version);
  // pyren weights the diagnostic version much more heavily than the other
  // three fields. This makes a diagnostic-version mismatch expensive, but it
  // still lets a very close supplier/soft/version variant be reported.
  return {
    distance: diag * 1000 + supplier + soft + version,
    parts: { diag, supplier, soft, version },
  };
}

/**
 * Match a parsed identity against one or more DDT4all autoidents.
 *
 * `options.project` is the selected DDT4all project/car code and
 * `options.projects` is the definition's project list. Other-project
 * definitions are excluded unless they are an exact match, matching pyren's
 * project rule. If no project-eligible candidate exists, the closest
 * other-project candidate is returned.
 *
 * The result keeps the old `exact` / `approximate` fields used by the scan UI
 * and adds `ranked` with every considered candidate and its weighted score.
 */
function matchAutoidents(autoidents, identity, options = {}) {
  const result = { exact: [], approximate: null, approximateCandidates: [], ranked: [] };
  if (!identity || !identity.diagVersion) return result;

  const list = Array.isArray(autoidents) ? autoidents : [];
  if (!list.length) return result;

  const project = strip(options.project).toUpperCase();
  const projects = (Array.isArray(options.projects) ? options.projects : [])
    .map((value) => strip(value).toUpperCase())
    .filter(Boolean);
  const inSelectedProject = !project || projects.length === 0 || projects.includes(project);

  const all = [];
  for (const auto of list) {
    if (!auto || typeof auto !== "object") continue;
    const scored = weightedDistance(identity, auto);
    all.push({
      auto,
      ...scored,
      projectEligible: inSelectedProject,
      projectMatch: !project || projects.length === 0 ? true : projects.includes(project),
    });
  }

  // pyren includes candidates from the selected project, plus any exact
  // identity regardless of project. If nothing qualifies, fall back to the
  // closest candidates from other projects.
  let pool = all.filter((candidate) => candidate.projectEligible || candidate.distance === 0);
  if (!pool.length) pool = all;
  pool.sort((a, b) => a.distance - b.distance);

  result.ranked = pool.map(({ auto, distance, parts, projectMatch }) => ({
    ...auto,
    matchKind: distance === 0 ? "exact" : "approximate",
    distance,
    delta: distance,
    matchScore: distance,
    parts,
    projectMatch,
  }));

  for (const candidate of result.ranked) {
    if (candidate.distance === 0) result.exact.push(candidate);
  }
  for (const candidate of result.ranked) {
    if (candidate.distance > 0) result.approximateCandidates.push(candidate);
  }

  if (result.exact.length === 0 && result.approximateCandidates.length > 0) {
    result.approximate = result.approximateCandidates[0];
  }
  return result;
}

module.exports = {
  cleanText,
  parseIdentity,
  parseLegacyIdentity,
  matchAutoidents,
  versionDistance,
  weightedDistance,
  decimalVersion,
  hexVersion,
};
