"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");

const { decodeValue, encodeValue, buildRequestPdu, decodeRequestResponse } = require("../lib/ddt4all/ecuData");

const fixtures = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "ddt4all-codec-cases.json"), "utf8")
);

function describeCase(c) {
  return JSON.stringify({ data: c.data, item: c.item, ecuEndian: c.ecuEndian });
}

test("decodeValue matches DDT4all for 700 randomized bit fields", () => {
  const failures = [];
  for (const c of fixtures.decode) {
    const decoded = decodeValue(c.data, c.item, c.response, c.ecuEndian);
    const actual = decoded ? decoded.display : null;
    if (actual !== c.expected) {
      failures.push({ ...c, actual, info: describeCase(c) });
      if (failures.length >= 8) break;
    }
  }
  assert.deepEqual(
    failures.map((f) => ({
      expected: f.expected,
      actual: f.actual,
      info: f.info,
      response: f.response,
    })),
    []
  );
});

test("encodeValue matches DDT4all for 500 randomized writes", () => {
  const failures = [];
  for (const c of fixtures.encode) {
    const bytes = [];
    for (let i = 0; i < c.sentbytes.length; i += 2) bytes.push(c.sentbytes.slice(i, i + 2));
    let actual = null;
    try {
      const encoded = encodeValue(c.data, c.item, c.value, bytes, c.ecuEndian);
      actual = encoded.join("");
    } catch (err) {
      actual = `ERROR: ${err.message}`;
    }
    if (actual !== c.expected) {
      failures.push({ ...c, actual, info: describeCase(c) });
      if (failures.length >= 8) break;
    }
  }
  assert.deepEqual(
    failures.map((f) => ({
      expected: f.expected,
      actual: f.actual,
      value: f.value,
      info: f.info,
      sentbytes: f.sentbytes,
    })),
    []
  );
});

test("buildRequestPdu matches DDT4all for value-list writes", () => {
  const failures = [];
  for (const c of fixtures.build) {
    let actual = null;
    try {
      actual = buildRequestPdu(c.request, c.values, c.data, c.ecuEndian).toString("hex").toUpperCase();
    } catch (err) {
      actual = `ERROR: ${err.message}`;
    }
    if (actual !== c.expected) {
      failures.push({ ...c, actual });
      if (failures.length >= 8) break;
    }
  }
  assert.deepEqual(
    failures.map((f) => ({ expected: f.expected, actual: f.actual, request: f.request, values: f.values })),
    []
  );
});

test("decodeRequestResponse returns units, invalid markers and raw values", () => {
  const request = {
    name: "ReadTest",
    sentbytes: "22F190",
    receivebyte_dataitems: {
      "Vin In Ascii": { firstbyte: 4, bitoffset: 0 },
      Short: { firstbyte: 30, bitoffset: 0 },
    },
  };
  const data = {
    "Vin In Ascii": { bytesascii: true, bitscount: 17 * 8, bytescount: 17, byte: true },
    Short: { bitscount: 8 },
  };
  const decoded = decodeRequestResponse(request, "62F1905646313233343536373839303132333435", data, "Big");
  assert.equal(decoded["Vin In Ascii"].display, "VF123456789012345");
  assert.equal(decoded["Vin In Ascii"].invalid, false);
  assert.equal(decoded.Short.invalid, true);
});
