"use strict";

const NRC_NAMES = {
  0x10: "generalReject",
  0x11: "serviceNotSupported",
  0x12: "subFunctionNotSupported",
  0x13: "incorrectMessageLengthOrInvalidFormat",
  0x14: "responseTooLong",
  0x21: "busyRepeatRequest",
  0x22: "conditionsNotCorrect",
  0x24: "requestSequenceError",
  0x25: "noResponseFromSubnetComponent",
  0x26: "failurePreventsExecutionOfRequestedAction",
  0x31: "requestOutOfRange",
  0x33: "securityAccessDenied",
  0x35: "invalidKey",
  0x36: "exceededNumberOfAttempts",
  0x37: "requiredTimeDelayNotExpired",
  0x70: "uploadDownloadNotAccepted",
  0x71: "transferDataSuspended",
  0x72: "generalProgrammingFailure",
  0x73: "wrongBlockSequenceCounter",
  0x78: "requestCorrectlyReceivedResponsePending",
  0x7e: "subFunctionNotSupportedInActiveSession",
  0x7f: "serviceNotSupportedInActiveSession",
  0x81: "rpmTooHigh",
  0x82: "rpmTooLow",
  0x83: "engineIsRunning",
  0x84: "engineIsNotRunning",
  0x85: "engineRunTimeTooLow",
  0x86: "temperatureTooHigh",
  0x87: "temperatureTooLow",
  0x88: "vehicleSpeedTooHigh",
  0x89: "vehicleSpeedTooLow",
  0x8a: "throttlePedalTooHigh",
  0x8b: "throttlePedalTooLow",
  0x8c: "transmissionRangeNotInNeutral",
  0x8d: "transmissionRangeNotInGear",
  0x8f: "brakeSwitchNotClosed",
  0x90: "shifterLeverNotInPark",
  0x91: "torqueConverterClutchLocked",
  0x92: "voltageTooHigh",
  0x93: "voltageTooLow",
};

const COMMON_DIDS = {
  0xf180: { name: "BootSoftwareIdentification", format: "ascii" },
  0xf181: { name: "ApplicationSoftwareIdentification", format: "ascii" },
  0xf186: { name: "ActiveDiagnosticSession", format: "hex" },
  0xf187: { name: "VehicleManufacturerSparePartNumber", format: "ascii" },
  0xf188: { name: "VehicleManufacturerECUSoftwareNumber", format: "ascii" },
  0xf189: { name: "VehicleManufacturerECUSoftwareVersionNumber", format: "ascii" },
  0xf18a: { name: "SystemSupplierIdentifier", format: "ascii" },
  0xf18b: { name: "ECUManufacturingDate", format: "hex" },
  0xf18c: { name: "ECUSerialNumber", format: "ascii" },
  0xf190: { name: "VIN", format: "ascii" },
  0xf191: { name: "VehicleManufacturerECUHardwareNumber", format: "ascii" },
  0xf192: { name: "SystemSupplierECUHardwareNumber", format: "ascii" },
  0xf193: { name: "SystemSupplierECUHardwareVersionNumber", format: "ascii" },
  0xf194: { name: "SystemSupplierECUSoftwareNumber", format: "ascii" },
  0xf195: { name: "SystemSupplierECUSoftwareVersionNumber", format: "ascii" },
  0xf197: { name: "SystemNameOrEngineType", format: "ascii" },
  0xf199: { name: "RepairShopCodeOrTesterSerialNumber", format: "hex" },
  0xf19d: { name: "ECUInstallationDate", format: "hex" },
};

const OBD_PID_DECODERS = {
  0x00: { name: "SupportedPIDs_01_20", unit: "bitmask", decode: (d) => `0x${d.subarray(0, 4).toString("hex").toUpperCase()}` },
  0x04: { name: "CalculatedEngineLoad", unit: "%", decode: (d) => Math.round((d[0] * 1000) / 255) / 10 },
  0x05: { name: "EngineCoolantTemp", unit: "degC", decode: (d) => d[0] - 40 },
  0x0c: { name: "EngineRPM", unit: "rpm", decode: (d) => Math.round((((d[0] << 8) | d[1]) / 4) * 10) / 10 },
  0x0d: { name: "VehicleSpeed", unit: "km/h", decode: (d) => d[0] },
  0x0f: { name: "IntakeAirTemp", unit: "degC", decode: (d) => d[0] - 40 },
  0x11: { name: "ThrottlePosition", unit: "%", decode: (d) => Math.round((d[0] * 1000) / 255) / 10 },
  0x20: { name: "SupportedPIDs_21_40", unit: "bitmask", decode: (d) => `0x${d.subarray(0, 4).toString("hex").toUpperCase()}` },
  0x40: { name: "SupportedPIDs_41_60", unit: "bitmask", decode: (d) => `0x${d.subarray(0, 4).toString("hex").toUpperCase()}` },
  0x42: { name: "ControlModuleVoltage", unit: "V", decode: (d) => Math.round((((d[0] << 8) | d[1]) / 1000) * 1000) / 1000 },
  0x46: { name: "AmbientAirTemp", unit: "degC", decode: (d) => d[0] - 40 },
  0x5b: { name: "HybridBatteryRemainingLife", unit: "%", decode: (d) => Math.round((d[0] * 1000) / 255) / 10 },
};

class UdsNegativeResponseError extends Error {
  constructor(sid, nrc, rawPdu) {
    const nrcName = NRC_NAMES[nrc] || "unknownNRC";
    super(`UDS Negative Response: SID=0x${sid.toString(16).toUpperCase().padStart(2, "0")} NRC=0x${nrc.toString(16).toUpperCase().padStart(2, "0")} (${nrcName})`);
    this.name = "UdsNegativeResponseError";
    this.sid = sid;
    this.nrc = nrc;
    this.nrcName = nrcName;
    this.rawPdu = rawPdu;
  }
}

function formatDtc2Bytes(b0, b1) {
  const sys = ["P", "C", "B", "U"][(b0 >> 6) & 0x03];
  const d1 = (b0 >> 4) & 0x03;
  const d2 = b0 & 0x0f;
  const d3 = (b1 >> 4) & 0x0f;
  const d4 = b1 & 0x0f;
  return `${sys}${d1}${d2.toString(16).toUpperCase()}${d3.toString(16).toUpperCase()}${d4.toString(16).toUpperCase()}`;
}

function formatDtc3Bytes(b0, b1, b2) {
  return `${formatDtc2Bytes(b0, b1)}-${b2.toString(16).toUpperCase().padStart(2, "0")}`;
}

function decodeDtcStatus(statusByte) {
  return {
    raw: statusByte,
    testFailed: Boolean(statusByte & 0x01),
    testFailedThisOperationCycle: Boolean(statusByte & 0x02),
    pendingDTC: Boolean(statusByte & 0x04),
    confirmedDTC: Boolean(statusByte & 0x08),
    testNotCompletedSinceLastClear: Boolean(statusByte & 0x10),
    testFailedSinceLastClear: Boolean(statusByte & 0x20),
    testNotCompletedThisOperationCycle: Boolean(statusByte & 0x40),
    warningIndicatorRequested: Boolean(statusByte & 0x80),
  };
}

function formatCleanAscii(buf) {
  return Array.from(buf)
    .filter((b) => b >= 0x20 && b <= 0x7e)
    .map((b) => String.fromCharCode(b))
    .join("")
    .trim();
}

class UdsClient {
  constructor(isotp, opts = {}) {
    this.isotp = isotp;
    this.p2Ms = opts.p2Ms ?? 1500;
    this.p2StarMs = opts.p2StarMs ?? 5000;
    this.maxPending = opts.maxPending ?? 20;
    this.testerPresentTimer = null;
  }

  /**
   * Send a UDS/OBD-II PDU and handle NRC 0x78 (ResponsePending) automatically.
   */
  async rawRequest(txId, rxId, pdu, userOpts = {}) {
    const reqBuf = Buffer.isBuffer(pdu) ? pdu : Buffer.from(pdu);
    if (reqBuf.length === 0) throw new Error("Empty UDS request PDU");
    const reqSid = reqBuf[0];
    const p2Ms = userOpts.p2Ms ?? userOpts.timeoutMs ?? this.p2Ms;
    const p2StarMs = userOpts.p2StarMs ?? this.p2StarMs;
    const maxPending = userOpts.maxPending ?? this.maxPending;

    this.isotp.activePairs.set(rxId, txId);

    return new Promise((resolve, reject) => {
      let pendingCount = 0;
      let timer = null;

      const resetTimer = (ms) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`UDS timeout (${ms} ms) waiting for 0x${rxId.toString(16).toUpperCase()} reply to SID 0x${reqSid.toString(16).toUpperCase()}`));
        }, ms);
      };

      const listener = {
        rxId,
        ext: userOpts.ext !== undefined ? Boolean(userOpts.ext) : rxId > 0x7ff,
        onPdu: (evt) => {
          const resp = evt.pdu;
          if (!resp || resp.length === 0) return;

          // Negative response
          if (resp[0] === 0x7f && resp.length >= 3) {
            const respSid = resp[1];
            const nrc = resp[2];
            if (respSid !== reqSid) return;
            if (nrc === 0x78) {
              pendingCount++;
              if (pendingCount > maxPending) {
                cleanup();
                reject(new Error(`Exceeded max UDS 0x78 ResponsePending count (${maxPending})`));
                return;
              }
              resetTimer(p2StarMs);
              return;
            }
            cleanup();
            reject(new UdsNegativeResponseError(respSid, nrc, resp));
            return;
          }

          // Positive response (reqSid + 0x40)
          if (resp[0] === ((reqSid + 0x40) & 0xff)) {
            cleanup();
            resolve({ ...evt, pdu: resp });
          }
        },
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.isotp.pduListeners.delete(listener);
      };

      this.isotp.pduListeners.add(listener);
      resetTimer(p2Ms);

      this.isotp.sendPdu(txId, rxId, reqBuf, userOpts).catch((err) => {
        cleanup();
        reject(err);
      });
    });
  }

  // ---------------- UDS Services (ISO 14229-1) ----------------

  async diagnosticSessionControl(txId, rxId, sessionType = 0x03, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x10, sessionType & 0x7f], opts);
    const p2Ms = res.pdu.length >= 4 ? ((res.pdu[2] << 8) | res.pdu[3]) : null;
    const p2StarMs = res.pdu.length >= 6 ? ((res.pdu[4] << 8) | res.pdu[5]) * 10 : null;
    return { sessionType: res.pdu[1], p2Ms, p2StarMs, raw: res.pdu, fdf: res.fdf };
  }

  async ecuReset(txId, rxId, resetType = 0x01, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x11, resetType & 0x7f], opts);
    return { resetType: res.pdu[1], powerDownTime: res.pdu.length >= 3 ? res.pdu[2] : null, raw: res.pdu };
  }

  async clearDiagnosticInformation(txId, rxId, groupOfDtc = 0xffffff, opts = {}) {
    const pdu = Buffer.from([0x14, (groupOfDtc >> 16) & 0xff, (groupOfDtc >> 8) & 0xff, groupOfDtc & 0xff]);
    const res = await this.rawRequest(txId, rxId, pdu, opts);
    return { cleared: true, groupOfDtc, raw: res.pdu };
  }

  async readDtcCountByStatusMask(txId, rxId, statusMask = 0xff, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x19, 0x01, statusMask & 0xff], opts);
    return {
      statusAvailabilityMask: res.pdu[2] ?? 0,
      formatId: res.pdu[3] ?? 0,
      count: res.pdu.length >= 6 ? (res.pdu[4] << 8) | res.pdu[5] : 0,
      raw: res.pdu,
    };
  }

  async readDtcByStatusMask(txId, rxId, statusMask = 0xff, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x19, 0x02, statusMask & 0xff], opts);
    const availabilityMask = res.pdu[2] ?? 0;
    const dtcs = [];
    for (let i = 3; i + 3 < res.pdu.length; i += 4) {
      const b0 = res.pdu[i];
      const b1 = res.pdu[i + 1];
      const b2 = res.pdu[i + 2];
      const st = res.pdu[i + 3];
      dtcs.push({
        code: formatDtc3Bytes(b0, b1, b2),
        baseCode: formatDtc2Bytes(b0, b1),
        rawHex: res.pdu.subarray(i, i + 3).toString("hex").toUpperCase(),
        status: decodeDtcStatus(st),
      });
    }
    return { statusAvailabilityMask: availabilityMask, dtcs, raw: res.pdu };
  }

  async readSupportedDtcs(txId, rxId, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x19, 0x0a], opts);
    const availabilityMask = res.pdu[2] ?? 0;
    const dtcs = [];
    for (let i = 3; i + 3 < res.pdu.length; i += 4) {
      dtcs.push({
        code: formatDtc3Bytes(res.pdu[i], res.pdu[i + 1], res.pdu[i + 2]),
        status: decodeDtcStatus(res.pdu[i + 3]),
      });
    }
    return { statusAvailabilityMask: availabilityMask, dtcs, raw: res.pdu };
  }

  async readDtcSnapshot(txId, rxId, dtc3Bytes, recordNumber = 0xff, opts = {}) {
    const dtc = Buffer.isBuffer(dtc3Bytes) ? dtc3Bytes : Buffer.from(dtc3Bytes, "hex");
    const res = await this.rawRequest(txId, rxId, [0x19, 0x04, dtc[0], dtc[1], dtc[2], recordNumber & 0xff], opts);
    return { raw: res.pdu, hex: res.pdu.toString("hex").toUpperCase() };
  }

  async readDtcExtendedData(txId, rxId, dtc3Bytes, recordNumber = 0xff, opts = {}) {
    const dtc = Buffer.isBuffer(dtc3Bytes) ? dtc3Bytes : Buffer.from(dtc3Bytes, "hex");
    const res = await this.rawRequest(txId, rxId, [0x19, 0x06, dtc[0], dtc[1], dtc[2], recordNumber & 0xff], opts);
    return { raw: res.pdu, hex: res.pdu.toString("hex").toUpperCase() };
  }

  async readDataByIdentifier(txId, rxId, dids, opts = {}) {
    const list = Array.isArray(dids) ? dids : [dids];
    const req = Buffer.alloc(1 + list.length * 2);
    req[0] = 0x22;
    list.forEach((d, idx) => req.writeUInt16BE(d & 0xffff, 1 + idx * 2));
    const res = await this.rawRequest(txId, rxId, req, opts);

    const items = [];
    if (list.length === 1 && res.pdu.length >= 3) {
      const did = res.pdu.readUInt16BE(1);
      const val = res.pdu.subarray(3);
      const info = COMMON_DIDS[did];
      items.push({
        did,
        didHex: `0x${did.toString(16).toUpperCase().padStart(4, "0")}`,
        name: info?.name || "",
        dataHex: val.toString("hex").toUpperCase(),
        ascii: formatCleanAscii(val),
        bytes: Array.from(val),
      });
    } else {
      items.push({
        did: list[0],
        didHex: `0x${list[0].toString(16).toUpperCase().padStart(4, "0")}`,
        dataHex: res.pdu.subarray(1).toString("hex").toUpperCase(),
        ascii: formatCleanAscii(res.pdu.subarray(1)),
      });
    }
    return { items, raw: res.pdu, fdf: res.fdf };
  }

  async writeDataByIdentifier(txId, rxId, did, dataBytes, opts = {}) {
    const payload = Buffer.isBuffer(dataBytes) ? dataBytes : Buffer.from(dataBytes);
    const req = Buffer.alloc(3 + payload.length);
    req[0] = 0x2e;
    req.writeUInt16BE(did & 0xffff, 1);
    payload.copy(req, 3);
    const res = await this.rawRequest(txId, rxId, req, opts);
    return { did: res.pdu.readUInt16BE(1), raw: res.pdu };
  }

  async securityAccessRequestSeed(txId, rxId, level = 0x01, dataRecord = Buffer.alloc(0), opts = {}) {
    const rec = Buffer.isBuffer(dataRecord) ? dataRecord : Buffer.from(dataRecord);
    const req = Buffer.concat([Buffer.from([0x27, level & 0xff]), rec]);
    const res = await this.rawRequest(txId, rxId, req, opts);
    return { level: res.pdu[1], seed: res.pdu.subarray(2), seedHex: res.pdu.subarray(2).toString("hex").toUpperCase() };
  }

  async securityAccessSendKey(txId, rxId, level = 0x02, keyBytes = Buffer.alloc(0), opts = {}) {
    const key = Buffer.isBuffer(keyBytes) ? keyBytes : Buffer.from(keyBytes);
    const req = Buffer.concat([Buffer.from([0x27, level & 0xff]), key]);
    const res = await this.rawRequest(txId, rxId, req, opts);
    return { level: res.pdu[1], unlocked: true, raw: res.pdu };
  }

  async routineControl(txId, rxId, subFunction, routineId, optionBytes = Buffer.alloc(0), opts = {}) {
    const opt = Buffer.isBuffer(optionBytes) ? optionBytes : Buffer.from(optionBytes);
    const req = Buffer.alloc(4 + opt.length);
    req[0] = 0x31;
    req[1] = subFunction & 0x7f;
    req.writeUInt16BE(routineId & 0xffff, 2);
    opt.copy(req, 4);
    const res = await this.rawRequest(txId, rxId, req, opts);
    return {
      subFunction: res.pdu[1],
      routineId: res.pdu.readUInt16BE(2),
      statusBytes: res.pdu.subarray(4),
      raw: res.pdu,
    };
  }

  async testerPresent(txId, rxId, suppressPosResp = false, opts = {}) {
    const sub = suppressPosResp ? 0x80 : 0x00;
    if (suppressPosResp) {
      await this.isotp.sendPdu(txId, rxId, Buffer.from([0x3e, sub]), opts);
      return { ok: true, suppressed: true };
    }
    const res = await this.rawRequest(txId, rxId, [0x3e, sub], opts);
    return { ok: true, suppressed: false, raw: res.pdu };
  }

  startTesterPresent(txId, rxId = null, intervalMs = 2000, suppressPosResp = true, opts = {}) {
    this.stopTesterPresent();
    this.testerPresentTimer = setInterval(() => {
      this.testerPresent(txId, rxId, suppressPosResp, opts).catch(() => {});
    }, Math.max(250, intervalMs));
    return true;
  }

  stopTesterPresent() {
    if (this.testerPresentTimer) {
      clearInterval(this.testerPresentTimer);
      this.testerPresentTimer = null;
    }
  }

  async controlDtcSetting(txId, rxId, settingType = 0x01, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x85, settingType & 0x7f], opts);
    return { settingType: res.pdu[1], raw: res.pdu };
  }

  // ---------------- SAE J1979 OBD-II Services ----------------

  async obdReadPid(txId, rxId, mode = 0x01, pid = 0x00, opts = {}) {
    const req = mode === 0x02 ? [0x02, pid & 0xff, opts.freezeFrame ?? 0x00] : [mode & 0xff, pid & 0xff];
    const res = await this.rawRequest(txId, rxId, req, opts);
    const dataOffset = mode === 0x02 ? 3 : 2;
    const payload = res.pdu.subarray(dataOffset);
    const dec = OBD_PID_DECODERS[pid];
    return {
      mode,
      pid,
      name: dec?.name || `PID_0x${pid.toString(16).toUpperCase().padStart(2, "0")}`,
      value: dec ? dec.decode(payload) : payload.toString("hex").toUpperCase(),
      unit: dec?.unit || "",
      dataHex: payload.toString("hex").toUpperCase(),
      raw: res.pdu,
    };
  }

  async obdReadDtcs(txId, rxId, mode = 0x03, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [mode & 0xff], opts);
    const dtcs = [];
    // SAE J1979 Mode 03/07/0A: [SID+0x40, count(or bytes directly in some ECUs), ...]
    // Standard ISO 15031-5 over ISO 15765-4: byte 1 is DTC count, followed by 2-byte pairs
    const startIdx = res.pdu.length % 2 === 0 ? 2 : 1;
    for (let i = startIdx; i + 1 < res.pdu.length; i += 2) {
      const b0 = res.pdu[i];
      const b1 = res.pdu[i + 1];
      if (b0 === 0 && b1 === 0) continue;
      dtcs.push({
        code: formatDtc2Bytes(b0, b1),
        rawHex: res.pdu.subarray(i, i + 2).toString("hex").toUpperCase(),
      });
    }
    return { mode, dtcs, raw: res.pdu };
  }

  async obdClearDtcs(txId, rxId, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x04], opts);
    return { cleared: true, raw: res.pdu };
  }

  async obdReadVin(txId, rxId, opts = {}) {
    const res = await this.rawRequest(txId, rxId, [0x09, 0x02], opts);
    const vin = formatCleanAscii(res.pdu.subarray(3));
    return { vin, raw: res.pdu };
  }
}

module.exports = {
  UdsClient,
  UdsNegativeResponseError,
  NRC_NAMES,
  COMMON_DIDS,
  OBD_PID_DECODERS,
  formatDtc2Bytes,
  formatDtc3Bytes,
  decodeDtcStatus,
};
