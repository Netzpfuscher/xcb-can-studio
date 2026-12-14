"use strict";

const { Ddt4allCatalog, Ddt4allError, normalizeCanId, canIdHex } = require("./catalog");
const { buildRequestPdu, decodeRequestResponse } = require("./ecuData");
const { parseIdentity, parseLegacyIdentity } = require("./ecuIdentity");

// Renault/DDT4all reuses the high bit of some sub-functions (e.g. 10C0,
// 1081) as part of the session type and still expects a positive reply.
// Only TesterPresent 3E80 is safely treated as "no response expected".
const SUPPRESSIBLE_SERVICES = new Set([0x3e]);

function normalizeProtocol(value) {
  const text = String(value || "can").toLowerCase();
  return ["canfd", "fd", "can-fd", "can_fd", "flexible"].includes(text) ? "canfd" : "can";
}

function protocolOptions(protocol, meta) {
  const fdf = protocol === "canfd";
  return {
    fdf,
    brs: fdf,
    txDl: fdf ? 64 : 8,
    ext: Boolean(meta.obd.ext),
    padByte: 0x00,
    p2Ms: 3000,
    p2StarMs: 10000,
    timeoutMs: 3000,
  };
}

function expectsResponse(pdu) {
  if (!pdu || pdu.length === 0) return false;
  const sid = pdu[0];
  if (SUPPRESSIBLE_SERVICES.has(sid) && pdu.length >= 2 && (pdu[1] & 0x80) !== 0) return false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorPayload(err) {
  const out = {
    error: err?.message || String(err),
    errorName: err?.name || "Error",
  };
  if (err && typeof err.nrc === "number") {
    out.nrc = err.nrc;
    out.nrcName = err.nrcName || null;
    if (Buffer.isBuffer(err.rawPdu)) out.rawPduHex = err.rawPdu.toString("hex").toUpperCase();
  }
  if (err && err.code) out.code = err.code;
  return out;
}

class Ddt4allService {
  constructor(options = {}) {
    this.getAdapter = options.getAdapter || (() => null);
    this.getObd = options.getObd || (() => null);
    this.catalog =
      options.catalog ||
      new Ddt4allCatalog({
        zipPath: options.zipPath,
        projectsPath: options.projectsPath,
        maxCachedEcus: options.maxCachedEcus,
      });
    this.session = null;
    this.sessionTimer = null;
    this.queue = Promise.resolve();
    this.keepaliveIntervalMs = Math.max(500, Number(options.keepaliveIntervalMs) || 2000);
    this.lastKeepaliveAt = null;
    this.lastKeepaliveError = null;
  }

  getCatalog() {
    return this.catalog;
  }

  _runExclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  _assertReady() {
    const adapter = this.getAdapter();
    if (!adapter || !adapter.connected) {
      throw new Ddt4allError("No CAN adapter connected. Open an adapter in Adapter Setup & Live first.", "DDT4ALL_NO_ADAPTER", 400);
    }
    if (!adapter.streaming) {
      throw new Ddt4allError("The CAN bus is not started. Start streaming in Adapter Setup & Live first.", "DDT4ALL_BUS_STOPPED", 400);
    }
    const obd = this.getObd();
    if (!obd || !obd.uds || !obd.isotp) {
      throw new Ddt4allError("OBD/UDS interface is not initialised for the connected adapter.", "DDT4ALL_NO_OBD", 400);
    }
    return { adapter, obd };
  }

  _context(href, protocol) {
    if (!href) throw new Ddt4allError("Missing ECU file reference", "DDT4ALL_BAD_ECU", 400);
    const meta = this.catalog.getEcu(href);
    if (!meta.supported) {
      throw new Ddt4allError(
        `ECU ${meta.ecuname} is not usable over CAN (protocol=${meta.obd.protocol}, tx=${meta.obd.txIdHex}, rx=${meta.obd.rxIdHex}).`,
        "DDT4ALL_UNSUPPORTED_ECU",
        400
      );
    }
    const protocolName = normalizeProtocol(protocol);
    const opts = protocolOptions(protocolName, meta);
    const definition = this.catalog.getDefinition(meta.href);
    return { meta, definition, protocol: protocolName, opts };
  }

  _findRequest(definition, requestName) {
    const all = Array.isArray(definition.requests) ? definition.requests : [];
    return (
      all.find((r) => r && r.name === requestName) ||
      all.find((r) => r && r.name && r.name.toLowerCase() === String(requestName || "").toLowerCase()) ||
      null
    );
  }

  async _send(obd, txId, rxId, pdu, opts) {
    const expects = expectsResponse(pdu);
    const started = Date.now();
    if (!expects) {
      await obd.isotp.sendPdu(txId, rxId, pdu, opts);
      return {
        sentHex: pdu.toString("hex").toUpperCase(),
        pdu: null,
        pduHex: null,
        noResponse: true,
        fdf: Boolean(opts.fdf),
        elapsedMs: Date.now() - started,
      };
    }
    const response = await obd.uds.rawRequest(txId, rxId, pdu, opts);
    return {
      sentHex: pdu.toString("hex").toUpperCase(),
      pdu: response.pdu,
      pduHex: response.pdu.toString("hex").toUpperCase(),
      noResponse: false,
      fdf: Boolean(response.fdf),
      elapsedMs: Date.now() - started,
    };
  }

  _decode(definition, request, pdu) {
    if (!pdu) return {};
    return decodeRequestResponse(request, pdu.toString("hex"), definition.data || {}, definition.endian || "");
  }

  /**
   * Probe one CAN request/response pair with TesterPresent. Used by the ECU
   * scan; a negative UDS response still proves that an ECU is present.
   */
  async probeAddress({ txId, rxId, ext, protocol, timeoutMs } = {}) {
    const tx = normalizeCanId(txId);
    const rx = normalizeCanId(rxId);
    if (tx === null || rx === null) {
      throw new Ddt4allError("A scan probe needs valid txId and rxId CAN identifiers", "DDT4ALL_BAD_SCAN_ID", 400);
    }
    const timeout = Math.min(3000, Math.max(50, Number(timeoutMs) || 150));

    return this._runExclusive(async () => {
      const { obd } = this._assertReady();
      const protocolName = normalizeProtocol(protocol);
      const fdf = protocolName === "canfd";
      const opts = {
        fdf,
        brs: fdf,
        txDl: fdf ? 64 : 8,
        ext: Boolean(ext) || tx > 0x7ff || rx > 0x7ff,
        padByte: 0x00,
        p2Ms: timeout,
        p2StarMs: Math.max(timeout, 1000),
        timeoutMs: timeout,
      };
      const started = Date.now();
      try {
        const res = await obd.uds.testerPresent(tx, rx, false, opts);
        return {
          ok: true,
          responded: true,
          txIdHex: canIdHex(tx),
          rxIdHex: canIdHex(rx),
          ext: opts.ext,
          pduHex: res.raw ? res.raw.toString("hex").toUpperCase() : null,
          elapsedMs: Date.now() - started,
        };
      } catch (err) {
        const elapsedMs = Date.now() - started;
        // 7F 3E xx (negative response) means the ECU answered.
        if (err && typeof err.nrc === "number") {
          return {
            ok: true,
            responded: true,
            txIdHex: canIdHex(tx),
            rxIdHex: canIdHex(rx),
            ext: opts.ext,
            nrc: err.nrc,
            nrcName: err.nrcName || null,
            pduHex: Buffer.isBuffer(err.rawPdu) ? err.rawPdu.toString("hex").toUpperCase() : null,
            elapsedMs,
          };
        }
        return {
          ok: false,
          responded: false,
          txIdHex: canIdHex(tx),
          rxIdHex: canIdHex(rx),
          ext: opts.ext,
          timedOut: /timeout/i.test(err?.message || ""),
          elapsedMs,
          ...errorPayload(err),
        };
      }
    });
  }

  /**
   * Read the Renault/UDS identification DIDs used by ddt4all's ECU scan:
   *   10 03, 22 F1 A0, 22 F1 8A, 22 F1 94, 22 F1 95
   * Falls back to the old 10 C0 + 21 80 identification when the UDS method
   * is not supported by the ECU. Matching is done against the ecu.zip
   * autoidents, so a responding address is no longer treated as proof that a
   * particular definition/version fits.
   */
  async identifyAddress({ txId, rxId, ext, protocol, timeoutMs, hrefs = [], project = "" } = {}) {
    const tx = normalizeCanId(txId);
    const rx = normalizeCanId(rxId);
    if (tx === null || rx === null) {
      throw new Ddt4allError("An ECU identification needs valid txId and rxId CAN identifiers", "DDT4ALL_BAD_SCAN_ID", 400);
    }
    const wanted = (Array.isArray(hrefs) ? hrefs : [])
      .filter((href) => typeof href === "string" && href)
      .slice(0, 64);
    const timeout = Math.min(3000, Math.max(200, Number(timeoutMs) || 500));

    return this._runExclusive(async () => {
      const { obd } = this._assertReady();
      const protocolName = normalizeProtocol(protocol);
      const fdf = protocolName === "canfd";
      const opts = {
        fdf,
        brs: fdf,
        txDl: fdf ? 64 : 8,
        ext: Boolean(ext) || tx > 0x7ff || rx > 0x7ff,
        padByte: 0x00,
        p2Ms: timeout,
        p2StarMs: Math.max(timeout, 1000),
        timeoutMs: timeout,
      };
      const send = async (hex) => {
        const response = await obd.uds.rawRequest(tx, rx, Buffer.from(hex, "hex"), opts);
        return response.pdu;
      };
      const readRaw = {};
      let identity = null;
      let source = null;
      let error = null;

      try {
        await send("1003");
        readRaw.diag = await send("22F1A0");
        readRaw.supplier = await send("22F18A");
        readRaw.soft = await send("22F194");
        readRaw.version = await send("22F195");
        identity = parseIdentity(readRaw);
        if (identity) source = "uds";
      } catch (err) {
        error = err.message;
      } finally {
        try { await send("1001"); } catch {}
      }

      // ddt4all falls back to the older 10 C0 / 21 80 identification for
      // ECUs that do not implement the UDS DIDs.
      if (!identity) {
        try {
          await send("10C0");
          readRaw.legacy = await send("2180");
          identity = parseLegacyIdentity(readRaw.legacy);
          if (identity) {
            source = "legacy";
            error = null;
          }
        } catch (err) {
          if (!error) error = err.message;
        } finally {
          try { await send("1081"); } catch {}
        }
      }

      if (identity) identity.source = source;
      const rawHex = {};
      for (const [key, value] of Object.entries(readRaw)) {
        if (Buffer.isBuffer(value)) rawHex[key] = value.toString("hex").toUpperCase();
      }

      const matches = wanted.map((href) => {
        if (!identity) return { href, matchKind: "none" };
        let matched;
        try {
          matched = this.catalog.matchEcuIdentity(href, identity, { project });
        } catch (err) {
          return { href, matchKind: "none", error: err.message };
        }
        if (matched.exact.length > 0) {
          return {
            href,
            matchKind: "exact",
            definitionVersion: matched.exact[0].version,
            delta: 0,
            matchScore: 0,
            matchParts: matched.exact[0].parts,
          };
        }
        if (matched.approximate) {
          return {
            href,
            matchKind: "approximate",
            definitionVersion: matched.approximate.version,
            delta: matched.approximate.delta,
            matchScore: matched.approximate.matchScore,
            matchParts: matched.approximate.parts,
          };
        }
        return { href, matchKind: "none" };
      });

      return {
        ok: true,
        responded: true,
        txIdHex: canIdHex(tx),
        rxIdHex: canIdHex(rx),
        ext: opts.ext,
        identity: identity || null,
        identification: {
          ok: Boolean(identity),
          source,
          error,
          rawHex,
        },
        matches,
      };
    });
  }

  async read({ href, requests, protocol, timeoutMs } = {}) {
    const names = Array.isArray(requests) ? requests.slice(0, 128) : [];
    if (names.length === 0) throw new Ddt4allError("No request names supplied", "DDT4ALL_NO_REQUESTS", 400);

    return this._runExclusive(async () => {
      const { obd } = this._assertReady();
      const ctx = this._context(href, protocol);
      const readTimeout = Number.isFinite(Number(timeoutMs))
        ? Math.max(50, Math.min(3000, Number(timeoutMs)))
        : null;
      const readOpts = readTimeout
        ? {
            ...ctx.opts,
            timeoutMs: readTimeout,
            p2Ms: readTimeout,
            p2StarMs: Math.max(readTimeout, 1000),
          }
        : ctx.opts;
      const results = [];
      for (const requestName of names) {
        const request = this._findRequest(ctx.definition, requestName);
        if (!request) {
          results.push({ request: requestName, ok: false, error: `Unknown request: ${requestName}` });
          continue;
        }
        let pdu;
        try {
          pdu = buildRequestPdu(request, null, ctx.definition.data || {}, ctx.definition.endian || "");
        } catch (err) {
          results.push({ request: requestName, ok: false, ...errorPayload(err) });
          continue;
        }
        try {
          const sent = await this._send(obd, ctx.meta.obd.txId, ctx.meta.obd.rxId, pdu, ctx.opts);
          results.push({
            request: requestName,
            ok: true,
            sentHex: sent.sentHex,
            pduHex: sent.pduHex,
            fdf: sent.fdf,
            noResponse: sent.noResponse,
            elapsedMs: sent.elapsedMs,
            values: this._decode(ctx.definition, request, sent.pdu),
          });
        } catch (err) {
          results.push({
            request: requestName,
            ok: false,
            sentHex: pdu.toString("hex").toUpperCase(),
            ...errorPayload(err),
          });
        }
      }

      return {
        ok: results.some((r) => r.ok),
        href: ctx.meta.href,
        protocol: ctx.protocol,
        txIdHex: ctx.meta.obd.txIdHex,
        rxIdHex: ctx.meta.obd.rxIdHex,
        ext: ctx.meta.obd.ext,
        results,
      };
    });
  }

  async execute({ href, requests, protocol } = {}) {
    const list = Array.isArray(requests) ? requests.slice(0, 64) : requests ? [requests] : [];
    if (list.length === 0) throw new Ddt4allError("No write request supplied", "DDT4ALL_NO_REQUESTS", 400);

    return this._runExclusive(async () => {
      const { obd } = this._assertReady();
      const ctx = this._context(href, protocol);
      const results = [];
      for (const item of list) {
        const requestName = typeof item === "string" ? item : item?.name;
        const values = typeof item === "object" && item ? item.values || {} : {};
        const delayMs = Math.min(10000, Math.max(0, Number(item?.delayMs) || 0));
        if (delayMs > 0) await sleep(delayMs);

        const request = this._findRequest(ctx.definition, requestName);
        if (!request) {
          results.push({ request: requestName, ok: false, error: `Unknown request: ${requestName}` });
          continue;
        }
        let pdu;
        try {
          pdu = buildRequestPdu(request, values, ctx.definition.data || {}, ctx.definition.endian || "");
        } catch (err) {
          results.push({ request: requestName, ok: false, ...errorPayload(err) });
          continue;
        }
        try {
          const sent = await this._send(obd, ctx.meta.obd.txId, ctx.meta.obd.rxId, pdu, ctx.opts);
          results.push({
            request: requestName,
            ok: true,
            sentHex: sent.sentHex,
            pduHex: sent.pduHex,
            fdf: sent.fdf,
            noResponse: sent.noResponse,
            elapsedMs: sent.elapsedMs,
            values: this._decode(ctx.definition, request, sent.pdu),
          });
        } catch (err) {
          results.push({
            request: requestName,
            ok: false,
            sentHex: pdu.toString("hex").toUpperCase(),
            ...errorPayload(err),
          });
        }
      }

      return {
        ok: results.some((r) => r.ok),
        href: ctx.meta.href,
        protocol: ctx.protocol,
        txIdHex: ctx.meta.obd.txIdHex,
        rxIdHex: ctx.meta.obd.rxIdHex,
        ext: ctx.meta.obd.ext,
        results,
      };
    });
  }

  _stopTimer() {
    if (this.sessionTimer) {
      clearInterval(this.sessionTimer);
      this.sessionTimer = null;
    }
  }

  _startKeepalive() {
    this._stopTimer();
    if (!this.session) return;
    const session = this.session;
    this.sessionTimer = setInterval(() => {
      if (!this.session || this.session !== session) return;
      this._runExclusive(async () => {
        if (!this.session || this.session !== session) return;
        const { obd } = this._assertReady();
        const pdu = Buffer.from(session.testerPresentHex, "hex");
        try {
          await this._send(obd, session.txId, session.rxId, pdu, session.opts);
          this.lastKeepaliveAt = Date.now();
          this.lastKeepaliveError = null;
        } catch (err) {
          this.lastKeepaliveError = err.message;
        }
      }).catch(() => {});
    }, this.keepaliveIntervalMs);
    if (typeof this.sessionTimer.unref === "function") this.sessionTimer.unref();
  }

  async startSession({ href, protocol } = {}) {
    return this._runExclusive(async () => {
      const { obd } = this._assertReady();
      const ctx = this._context(href, protocol);
      this._stopTimer();
      this.session = null;

      let sessionResult = { ok: false, skipped: false };
      const commandHex = String(ctx.meta.session?.commandHex || "").toUpperCase();
      if (commandHex) {
        try {
          const sent = await this._send(
            obd,
            ctx.meta.obd.txId,
            ctx.meta.obd.rxId,
            Buffer.from(commandHex, "hex"),
            ctx.opts
          );
          sessionResult = {
            ok: true,
            sentHex: sent.sentHex,
            pduHex: sent.pduHex,
            noResponse: sent.noResponse,
            elapsedMs: sent.elapsedMs,
          };
        } catch (err) {
          sessionResult = { ok: false, ...errorPayload(err) };
        }
      } else {
        sessionResult = { ok: true, skipped: true, reason: "No session request defined" };
      }

      this.session = {
        href: ctx.meta.href,
        ecuname: ctx.meta.ecuname,
        protocol: ctx.protocol,
        txId: ctx.meta.obd.txId,
        rxId: ctx.meta.obd.rxId,
        txIdHex: ctx.meta.obd.txIdHex,
        rxIdHex: ctx.meta.obd.rxIdHex,
        ext: ctx.meta.obd.ext,
        opts: ctx.opts,
        testerPresentHex: String(ctx.meta.testerPresentHex || "3E").toUpperCase(),
        sessionCommandHex: commandHex,
        sessionLabel: ctx.meta.session?.label || null,
        startedAt: Date.now(),
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        lastError: sessionResult.ok ? null : sessionResult.error || null,
      };
      this.lastKeepaliveAt = null;
      this.lastKeepaliveError = null;
      this._startKeepalive();

      return {
        ok: true,
        session: this._sessionSnapshot(),
        sessionResult,
        warning: sessionResult.ok ? null : `Diagnostic session request failed: ${sessionResult.error}`,
      };
    });
  }

  async stopSession() {
    this._stopTimer();
    const previous = this.session ? this._sessionSnapshot() : null;
    this.session = null;
    this.lastKeepaliveAt = null;
    this.lastKeepaliveError = null;
    return { ok: true, stopped: Boolean(previous), session: null };
  }

  _sessionSnapshot() {
    if (!this.session) return null;
    return {
      href: this.session.href,
      ecuname: this.session.ecuname,
      protocol: this.session.protocol,
      txIdHex: this.session.txIdHex,
      rxIdHex: this.session.rxIdHex,
      ext: this.session.ext,
      sessionCommandHex: this.session.sessionCommandHex,
      sessionLabel: this.session.sessionLabel,
      testerPresentHex: this.session.testerPresentHex,
      startedAt: this.session.startedAt,
      keepaliveIntervalMs: this.session.keepaliveIntervalMs,
      lastKeepaliveAt: this.lastKeepaliveAt,
      lastKeepaliveError: this.lastKeepaliveError,
      lastError: this.session.lastError,
    };
  }

  status() {
    return {
      catalog: this.catalog.getStatus(),
      session: this._sessionSnapshot(),
      keepaliveIntervalMs: this.keepaliveIntervalMs,
    };
  }

  reset() {
    this._stopTimer();
    this.session = null;
    this.lastKeepaliveAt = null;
    this.lastKeepaliveError = null;
  }

  close() {
    this.reset();
    this.catalog.close();
  }
}

module.exports = {
  Ddt4allService,
  Ddt4allError,
  normalizeProtocol,
  protocolOptions,
  expectsResponse,
};
