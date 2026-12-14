"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { parseIdentity, matchAutoidents } = require("../lib/ddt4all/ecuIdentity");

function pdu(hex) {
  return Buffer.from(hex.replace(/[^0-9a-fA-F]/g, ""), "hex");
}

const identity = parseIdentity({
  diag: pdu("62F1A05B"),
  supplier: pdu("62F18A434F4E54494E454E54414C204155544F4D4F54495645"),
  soft: pdu("62F194313432393241"),
  version: pdu("62F19530383030"),
});

test("parses the DDT4all UDS identification DIDs", () => {
  assert.equal(identity.diagVersion, "91");
  assert.equal(identity.supplier, "CONTINENTAL AUTOMOTIVE");
  assert.equal(identity.soft, "14292A");
  assert.equal(identity.version, "0800");
});

test("matches exact autoidents with an exact identity", () => {
  const result = matchAutoidents(
    [
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL AUTOMOTIVE                 ",
        soft_version: "14292A",
        version: "0800",
      },
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL AUTOMOTIVE",
        soft_version: "14292A",
        version: "0801",
      },
    ],
    identity
  );
  assert.equal(result.exact.length, 1);
  assert.equal(result.exact[0].version.trim(), "0800");
  assert.equal(result.approximate, null);
});

test("falls back to the closest approximate version", () => {
  const result = matchAutoidents(
    [
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL AUTOMOTIVE",
        soft_version: "14292A",
        version: "0710",
      },
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL AUTOMOTIVE",
        soft_version: "14292A",
        version: "07F0",
      },
    ],
    identity
  );
  assert.equal(result.exact.length, 0);
  assert.equal(result.approximate.version, "07F0");
  assert.ok(result.approximate.delta < 32);
});

test("uses a weighted score when supplier and software fields differ slightly", () => {
  const result = matchAutoidents(
    [
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL AUTOMOTIVE",
        soft_version: "14292A",
        version: "0800",
      },
    ],
    {
      ...identity,
      supplier: "CONTINENTAL AUTOMOTIVE LTD",
      soft: "14292B",
      version: "0801",
    }
  );
  assert.equal(result.exact.length, 0);
  assert.equal(result.approximate.version, "0800");
  assert.ok(result.approximate.matchScore > 0);
  assert.ok(result.approximate.matchScore < 1000);
  assert.equal(result.ranked[0].matchKind, "approximate");
});

test("supports pyren-style question-mark wildcards in AutoIdents", () => {
  const result = matchAutoidents(
    [
      {
        diagnostic_version: "91",
        supplier_code: "CONTINENTAL ?UTOMOTIVE",
        soft_version: "14292?",
        version: "08?0",
      },
    ],
    identity
  );
  assert.equal(result.exact.length, 1);
  assert.equal(result.exact[0].matchScore, 0);
});

test("prefers a project candidate and still allows an exact other-project identity", () => {
  const candidates = [
    {
      diagnostic_version: "91",
      supplier_code: "CONTINENTAL AUTOMOTIVE",
      soft_version: "14292A",
      version: "0800",
    },
  ];
  const allowed = matchAutoidents(candidates, identity, { project: "XCB", projects: ["XCB"] });
  assert.equal(allowed.exact.length, 1);

  const otherProject = matchAutoidents(candidates, identity, { project: "OTHER", projects: ["XCB"] });
  assert.equal(otherProject.exact.length, 1);
});

test("does not exact-match a different diagnostic version or supplier", () => {
  const differentDiag = matchAutoidents(
    [{ diagnostic_version: "92", supplier_code: "CONTINENTAL AUTOMOTIVE", soft_version: "14292A", version: "0800" }],
    identity
  );
  assert.equal(differentDiag.exact.length, 0);
  // ddt4all's checkApproximate ignores the diagnostic version and can still
  // report this as an approximate match when supplier + soft agree.
  assert.equal(differentDiag.approximate.version, "0800");

  assert.equal(
    matchAutoidents(
      [{ diagnostic_version: "91", supplier_code: "BOSCH", soft_version: "14292A", version: "0800" }],
      identity
    ).exact.length,
    0
  );
});
