"use strict";

// pyren's ECU dump reads these services only: read-freeze-frame/data/status,
// read-memory, identification and ReadDataByIdentifier. Service 19 is limited
// to the read-DTC path (1902), as in pyren's saveDump filter.
const BACKUP_READ_SERVICES = new Set(["12", "17", "19", "1A", "21", "22", "23"]);

const fs = require("fs");
const path = require("path");

const { ZipArchive } = require("./zipArchive");
const { buildRequestPdu, findKey } = require("./ecuData");
const { matchAutoidents } = require("./ecuIdentity");

class Ddt4allError extends Error {
  constructor(message, code = "DDT4ALL_ERROR", status = 400) {
    super(message);
    this.name = "Ddt4allError";
    this.code = code;
    this.status = status;
  }
}

function normalizeCanId(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]+$/.test(text)) return null;
  const id = Number.parseInt(text, 16);
  return Number.isFinite(id) ? id : null;
}

function canIdHex(id) {
  return id === null || id === undefined ? null : `0x${id.toString(16).toUpperCase()}`;
}

function sanitizeRequest(request) {
  return {
    name: request.name,
    sentbytes: String(request.sentbytes || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase(),
    manualsend: Boolean(request.manualsend),
    minbytes: Number(request.minbytes || 0),
    shiftbytescount: Number(request.shiftbytescount || 0),
    sendbyte_dataitems: request.sendbyte_dataitems || {},
    receivebyte_dataitems: request.receivebyte_dataitems || {},
  };
}

function collectScreenRequests(screen) {
  const names = new Set();
  for (const display of screen.displays || []) {
    if (display && display.request) names.add(display.request);
  }
  for (const input of screen.inputs || []) {
    if (input && input.request) names.add(input.request);
  }
  for (const button of screen.buttons || []) {
    for (const send of button.send || []) {
      if (send && send.RequestName) names.add(send.RequestName);
    }
  }
  for (const presend of screen.presend || []) {
    if (presend && presend.RequestName) names.add(presend.RequestName);
  }
  return Array.from(names);
}

class Ddt4allCatalog {
  constructor(options = {}) {
    this.zipPath = options.zipPath || path.join(__dirname, "..", "..", "ecu_def", "ecu.zip");
    this.projectsPath = options.projectsPath || path.join(__dirname, "projects.json");
    this.addressingPath = options.addressingPath || path.join(__dirname, "addressing.json");
    this.maxCachedEcus = Math.max(1, Number(options.maxCachedEcus) || 3);

    this.zip = null;
    this.zipMtimeMs = 0;
    this.db = null;
    this.dbByName = null;
    this.projects = null;
    this.addressing = null;
    this.rawCache = new Map();
    this.metaCache = new Map();
    this.definitionCache = new Map();
    this.lastError = null;
  }

  _ensureArchive() {
    let stat;
    try {
      stat = fs.statSync(this.zipPath);
    } catch {
      throw new Ddt4allError(`DDT4all ECU database not found at ${this.zipPath}`, "DDT4ALL_ZIP_MISSING", 503);
    }
    if (!stat.isFile()) {
      throw new Ddt4allError(`DDT4all ECU database is not a file: ${this.zipPath}`, "DDT4ALL_ZIP_MISSING", 503);
    }
    if (!this.zip || stat.mtimeMs !== this.zipMtimeMs) {
      try {
        if (this.zip) this.zip.close();
        this.zip = new ZipArchive(this.zipPath);
        this.zip.list(); // parse central directory now so errors surface here
        this.zipMtimeMs = stat.mtimeMs;
        this.db = null;
        this.dbByName = null;
        this.rawCache.clear();
        this.metaCache.clear();
        this.definitionCache.clear();
      } catch (err) {
        this.zip = null;
        this.db = null;
        this.dbByName = null;
        this.rawCache.clear();
        this.metaCache.clear();
        this.definitionCache.clear();
        throw new Ddt4allError(`Cannot open DDT4all ECU database: ${err.message}`, "DDT4ALL_ZIP_INVALID", 503);
      }
    }
    return this.zip;
  }

  _loadDb() {
    // Cheap stat + mtime check so replacing ecu.zip at runtime is picked up.
    const zip = this._ensureArchive();
    if (this.db) return this.db;
    let text;
    try {
      text = zip.readText("db.json");
    } catch (err) {
      throw new Ddt4allError(`Cannot read db.json from ECU database: ${err.message}`, "DDT4ALL_DB_INVALID", 503);
    }
    if (!text) {
      throw new Ddt4allError("ECU database is missing db.json", "DDT4ALL_DB_MISSING", 503);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Ddt4allError(`Cannot parse db.json: ${err.message}`, "DDT4ALL_DB_INVALID", 503);
    }
    this.db = {};
    this.dbByName = new Map();
    for (const [href, meta] of Object.entries(parsed)) {
      if (!meta || typeof meta !== "object") continue;
      if (!href.toLowerCase().endsWith(".json") || href.toLowerCase().endsWith(".json.layout")) continue;
      this.db[href] = meta;
      this.dbByName.set(href.toLowerCase(), href);
    }
    return this.db;
  }

  _loadProjects() {
    if (this.projects) return this.projects;
    try {
      this.projects = JSON.parse(fs.readFileSync(this.projectsPath, "utf8")) || {};
    } catch {
      this.projects = {};
    }
    return this.projects;
  }

  _loadAddressing() {
    if (this.addressing) return this.addressing;
    try {
      this.addressing = JSON.parse(fs.readFileSync(this.addressingPath, "utf8")) || {};
    } catch {
      this.addressing = {};
    }
    return this.addressing;
  }

  _resolveHref(href) {
    this._loadDb();
    if (!href) throw new Ddt4allError("Missing ECU file reference", "DDT4ALL_BAD_ECU", 400);
    const key = String(href);
    if (this.db[key]) return key;
    const lower = key.toLowerCase();
    if (this.dbByName.has(lower)) return this.dbByName.get(lower);
    throw new Ddt4allError(`Unknown ECU definition: ${href}`, "DDT4ALL_UNKNOWN_ECU", 404);
  }

  _readDefinition(href) {
    const resolved = this._resolveHref(href);
    if (this.definitionCache.has(resolved)) {
      const cached = this.definitionCache.get(resolved);
      this.definitionCache.delete(resolved);
      this.definitionCache.set(resolved, cached);
      return cached;
    }
    const zip = this._ensureArchive();
    let definition;
    try {
      const text = zip.readText(resolved);
      if (!text) throw new Error("entry not found");
      definition = JSON.parse(text);
    } catch (err) {
      throw new Ddt4allError(`Cannot read ECU definition ${resolved}: ${err.message}`, "DDT4ALL_ECU_READ_FAILED", 500);
    }
    if (!definition || typeof definition !== "object") {
      throw new Ddt4allError(`Invalid ECU definition ${resolved}`, "DDT4ALL_ECU_INVALID", 500);
    }
    this.definitionCache.set(resolved, definition);
    while (this.definitionCache.size > 12) {
      const oldest = this.definitionCache.keys().next().value;
      this.definitionCache.delete(oldest);
    }
    return definition;
  }

  _readEcu(href) {
    const resolved = this._resolveHref(href);
    if (this.rawCache.has(resolved)) {
      // LRU touch
      const cached = this.rawCache.get(resolved);
      this.rawCache.delete(resolved);
      this.rawCache.set(resolved, cached);
      return cached;
    }

    const zip = this._ensureArchive();
    const definition = this._readDefinition(resolved);

    let layout = { screens: {}, categories: {} };
    let layoutError = null;
    try {
      const layoutText = zip.readText(`${resolved}.layout`);
      if (layoutText) layout = JSON.parse(layoutText);
    } catch (err) {
      layoutError = err.message;
    }
    if (!layout || typeof layout !== "object") layout = { screens: {}, categories: {} };
    if (!layout.screens || typeof layout.screens !== "object") layout.screens = {};
    if (!layout.categories || typeof layout.categories !== "object") layout.categories = {};

    const record = { href: resolved, definition, layout, layoutError };
    record.session = this._sessionFor(definition);
    record.testerPresentHex = this._testerPresentFor(definition);
    this.rawCache.set(resolved, record);
    while (this.rawCache.size > this.maxCachedEcus) {
      const oldest = this.rawCache.keys().next().value;
      this.rawCache.delete(oldest);
    }
    return record;
  }

  _metaFor(href) {
    this._loadDb();
    return this.db[href] || {};
  }

  listCars() {
    const db = this._loadDb();
    const projects = this._loadProjects();
    const cars = new Map();
    for (const [href, meta] of Object.entries(db)) {
      if (String(meta.protocol || "").toUpperCase() !== "CAN") continue;
      for (const project of meta.projects || []) {
        const code = String(project || "").trim().toUpperCase();
        if (!code || code.startsWith("#")) continue;
        if (!cars.has(code)) {
          const mapped = projects[code];
          cars.set(code, {
            code,
            key: mapped?.key || code,
            name: mapped?.name || code,
            ecuCount: 0,
          });
        }
        cars.get(code).ecuCount++;
      }
    }
    return Array.from(cars.values()).sort((a, b) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code));
  }

  listEcus(carCode) {
    const db = this._loadDb();
    const target = String(carCode || "").trim().toUpperCase();
    if (!target) throw new Ddt4allError("Missing car/project code", "DDT4ALL_BAD_CAR", 400);
    const result = [];
    for (const [href, meta] of Object.entries(db)) {
      if (String(meta.protocol || "").toUpperCase() !== "CAN") continue;
      const projects = (meta.projects || []).map((p) => String(p || "").toUpperCase());
      if (target !== "ALL" && !projects.includes(target)) continue;
      result.push({
        href,
        ecuname: meta.ecuname || href.replace(/\.json$/i, ""),
        group: meta.group || "",
        address: meta.address || "",
        protocol: meta.protocol || "CAN",
        projectCount: projects.length,
      });
    }
    result.sort(
      (a, b) =>
        String(a.group).localeCompare(String(b.group)) ||
        String(a.ecuname).localeCompare(String(b.ecuname)) ||
        a.href.localeCompare(b.href)
    );
    return result;
  }

  listScanTargets(carCode) {
    const car = String(carCode || "").trim().toUpperCase();
    if (!car) throw new Ddt4allError("Missing car/project code", "DDT4ALL_BAD_CAR", 400);
    const ecus = this.listEcus(car);
    const addressing = this._loadAddressing();
    const map = addressing[car] || addressing.ALL || null;
    if (!map) {
      return {
        car,
        targets: [],
        totalEcus: ecus.length - skippedPseudo,
        totalAddresses: 0,
        unmappedEcus: ecus.length - skippedPseudo,
        hasAddressing: false,
        warning: "No DDT4all addressing map is available for this car/project.",
      };
    }

    const targets = new Map();
    const addresses = new Set();
    let unmappedEcus = 0;
    let skippedPseudo = 0;

    const lookup = (table, key) => {
      if (!table) return null;
      return table[key] || table[key.replace(/^0+/, "")] || table[key.padStart(2, "0")] || null;
    };

    for (const ecu of ecus) {
      const address = String(ecu.address || "").toUpperCase().padStart(2, "0");
      // Address 00 is DDT4all's pseudo-entry for "CAN 500 kbps", not an ECU.
      if (address === "00") {
        skippedPseudo++;
        continue;
      }
      addresses.add(address);
      const candidates = [];

      const tx11 = lookup(map.dnat, address);
      const rx11 = lookup(map.snat, address);
      if (tx11 && rx11) candidates.push({ txIdHex: String(tx11).toUpperCase(), rxIdHex: String(rx11).toUpperCase(), ext: false });

      const tx29 = lookup(map.dnat_ext, address);
      const rx29 = lookup(map.snat_ext, address);
      if (tx29 && rx29) candidates.push({ txIdHex: String(tx29).toUpperCase(), rxIdHex: String(rx29).toUpperCase(), ext: true });

      if (candidates.length === 0) {
        unmappedEcus++;
        continue;
      }

      for (const candidate of candidates) {
        const txId = normalizeCanId(candidate.txIdHex);
        const rxId = normalizeCanId(candidate.rxIdHex);
        if (txId === null || rxId === null) continue;
        const key = `${candidate.txIdHex}:${candidate.rxIdHex}:${candidate.ext ? 1 : 0}`;
        if (!targets.has(key)) {
          targets.set(key, {
            txId,
            rxId,
            txIdHex: canIdHex(txId),
            rxIdHex: canIdHex(rxId),
            ext: candidate.ext,
            ecus: [],
          });
        }
        const target = targets.get(key);
        if (!target.ecus.some((other) => other.href === ecu.href)) {
          target.ecus.push({
            href: ecu.href,
            ecuname: ecu.ecuname,
            group: ecu.group,
            address: ecu.address,
          });
        }
      }
    }

    const result = Array.from(targets.values()).sort(
      (a, b) => Number(a.ext) - Number(b.ext) || a.txId - b.txId || a.rxId - b.rxId
    );
    return {
      car,
      targets: result,
      totalEcus: ecus.length - skippedPseudo,
      totalAddresses: addresses.size,
      unmappedEcus,
      hasAddressing: true,
      warning:
        unmappedEcus > 0
          ? `${unmappedEcus} ECU definition(s) have no request/response pair in the addressing map and cannot be probed.`
          : null,
    };
  }

  _sessionFor(definition) {
    const requests = Array.isArray(definition.requests) ? definition.requests : [];
    const dataMap = definition.data || {};
    const endian = definition.endian || "";
    const candidates = requests.filter(
      (r) =>
        r &&
        typeof r.name === "string" &&
        /START/i.test(r.name) &&
        /DIAG/i.test(r.name) &&
        /SESSION/i.test(r.name)
    );

    for (const request of candidates) {
      for (const [dataName, dataItem] of Object.entries(request.sendbyte_dataitems || {})) {
        if (!/SESSION/i.test(dataName) || !/NAME/i.test(dataName)) continue;
        const dataKey = findKey(dataMap, dataName);
        if (!dataKey) continue;
        const dataDef = dataMap[dataKey];
        for (const label of Object.values(dataDef.lists || {})) {
          if (!/EXTENDED/i.test(String(label))) continue;
          try {
            const pdu = buildRequestPdu(request, { [dataName]: String(label) }, dataMap, endian);
            return {
              commandHex: pdu.toString("hex").toUpperCase(),
              requestName: request.name,
              label: String(label),
              source: "request",
            };
          } catch {
            // try the next label / fall back to 10C0
          }
        }
      }
    }

    // DDT4all starts with "After sales (default) [10C0]" selected and only
    // switches away from it when a session-name list contains EXTENDED.
    return { commandHex: "10C0", requestName: null, label: null, source: "default" };
  }

  _testerPresentFor(definition) {
    const requests = Array.isArray(definition.requests) ? definition.requests : [];
    for (const request of requests) {
      if (!request || typeof request.name !== "string") continue;
      if (/TESTER/i.test(request.name) && /PRESENT/i.test(request.name)) {
        const hex = String(request.sentbytes || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
        if (hex) return hex;
      }
    }
    return "3E";
  }

  _screenIndex(layout) {
    const screens = layout.screens || {};
    const screenNames = Object.keys(screens);
    const categories = [];
    const categorized = new Set();

    for (const [name, items] of Object.entries(layout.categories || {})) {
      const valid = (Array.isArray(items) ? items : []).filter((screen) => Object.prototype.hasOwnProperty.call(screens, screen));
      for (const screen of valid) categorized.add(screen);
      if (valid.length > 0) categories.push({ name, screens: valid });
    }
    const uncategorized = screenNames.filter((name) => !categorized.has(name));
    if (uncategorized.length > 0) {
      categories.push({ name: categories.length ? "Other / Uncategorized" : "Screens", screens: uncategorized });
    }

    return {
      categories,
      screens: screenNames.map((name) => {
        const screen = screens[name] || {};
        return {
          name,
          width: Number(screen.width || 8000),
          height: Number(screen.height || 6000),
        };
      }),
    };
  }

  getStatus() {
    try {
      const zip = this._ensureArchive();
      const db = this._loadDb();
      return {
        ok: true,
        zipPath: this.zipPath,
        zipBytes: fs.statSync(this.zipPath).size,
        entries: zip.list().length,
        ecuDefinitions: Object.keys(db).length,
        cars: this.listCars().length,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        zipPath: this.zipPath,
        error: err.message,
        code: err.code || "DDT4ALL_ERROR",
      };
    }
  }

  getAutoidents(href) {
    const resolved = this._resolveHref(href);
    const meta = this._metaFor(resolved);
    return Array.isArray(meta.autoidents)
      ? meta.autoidents.filter((auto) => auto && typeof auto === "object").map((auto) => ({ ...auto }))
      : [];
  }

  matchEcuIdentity(href, identity, options = {}) {
    const resolved = this._resolveHref(href);
    const meta = this._metaFor(resolved);
    return matchAutoidents(this.getAutoidents(resolved), identity, {
      project: options.project,
      projects: meta.projects || [],
    });
  }

  getEcu(href) {
    const record = this._readEcu(href);
    if (this.metaCache.has(record.href)) {
      const cached = this.metaCache.get(record.href);
      this.metaCache.delete(record.href);
      this.metaCache.set(record.href, cached);
      return cached;
    }
    const definition = record.definition;
    const obd = definition.obd || {};
    const txId = normalizeCanId(obd.send_id);
    const rxId = normalizeCanId(obd.recv_id);
    const protocol = String(obd.protocol || "").toUpperCase();
    const index = this._screenIndex(record.layout);
    const requests = Array.isArray(definition.requests) ? definition.requests : [];
    const meta = this._metaFor(record.href);

    const result = {
      href: record.href,
      ecuname: definition.ecuname || meta.ecuname || record.href,
      obd: {
        protocol: protocol || "UNKNOWN",
        txId,
        rxId,
        txIdHex: canIdHex(txId),
        rxIdHex: canIdHex(rxId),
        ext: (txId ?? 0) > 0x7ff || (rxId ?? 0) > 0x7ff,
        baudrate: Number(obd.baudrate || 0) || null,
        funcaddr: obd.funcaddr || meta.address || null,
        funcname: obd.funcname || meta.group || null,
      },
      supported: protocol === "CAN" && txId !== null && rxId !== null,
      endian: definition.endian || "",
      requestCount: requests.length,
      dataCount: Object.keys(definition.data || {}).length,
      layout: {
        hasScreens: index.screens.length > 0,
        categories: index.categories,
        screens: index.screens,
        totalScreens: index.screens.length,
        layoutError: record.layoutError,
      },
      session: record.session,
      testerPresentHex: record.testerPresentHex,
      warnings:
        protocol === "CAN"
          ? []
          : [`This ECU uses ${protocol || "an unknown"} protocol; only CAN ECUs can be diagnosed by this view.`],
    };
    this.metaCache.set(record.href, result);
    while (this.metaCache.size > this.maxCachedEcus) {
      const oldest = this.metaCache.keys().next().value;
      this.metaCache.delete(oldest);
    }
    return result;
  }

  getScreen(href, screenName) {
    const record = this._readEcu(href);
    const screens = record.layout.screens || {};
    const name = Object.prototype.hasOwnProperty.call(screens, screenName)
      ? screenName
      : Object.keys(screens).find((s) => s.toLowerCase() === String(screenName || "").toLowerCase());
    if (!name) throw new Ddt4allError(`Unknown layout screen: ${screenName}`, "DDT4ALL_UNKNOWN_SCREEN", 404);
    const screen = screens[name] && typeof screens[name] === "object" ? screens[name] : {};
    const usableRequests = new Set(collectScreenRequests(screen));

    const requests = {};
    const data = {};
    for (const request of record.definition.requests || []) {
      if (!request || !usableRequests.has(request.name)) continue;
      requests[request.name] = sanitizeRequest(request);
      for (const dataName of [
        ...Object.keys(request.sendbyte_dataitems || {}),
        ...Object.keys(request.receivebyte_dataitems || {}),
      ]) {
        const dataKey = findKey(record.definition.data || {}, dataName);
        if (dataKey) data[dataKey] = record.definition.data[dataKey];
      }
    }

    return {
      href: record.href,
      name,
      screen: {
        width: Number(screen.width || 8000),
        height: Number(screen.height || 6000),
        color: screen.color || "rgb(255,255,255)",
        labels: screen.labels || [],
        displays: screen.displays || [],
        inputs: screen.inputs || [],
        buttons: screen.buttons || [],
        presend: screen.presend || [],
      },
      requests,
      data,
      stats: {
        labels: (screen.labels || []).length,
        displays: (screen.displays || []).length,
        inputs: (screen.inputs || []).length,
        buttons: (screen.buttons || []).length,
        requests: Object.keys(requests).length,
        data: Object.keys(data).length,
      },
    };
  }

  listRequests(href, options = {}) {
    const record = this._readEcu(href);
    const search = String(options.search || "").trim().toLowerCase();
    const offset = Math.max(0, Number(options.offset) || 0);
    const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
    const all = (record.definition.requests || []).filter((r) => r && typeof r.name === "string");
    const filtered = search
      ? all.filter(
          (r) =>
            r.name.toLowerCase().includes(search) ||
            String(r.sentbytes || "").toLowerCase().includes(search)
        )
      : all;
    const page = filtered.slice(offset, offset + limit).map((r) => ({
      name: r.name,
      sentbytes: String(r.sentbytes || "").toUpperCase(),
      manualsend: Boolean(r.manualsend),
      hasRead: Object.keys(r.receivebyte_dataitems || {}).length > 0,
      hasWrite: Object.keys(r.sendbyte_dataitems || {}).length > 0,
      readCount: Object.keys(r.receivebyte_dataitems || {}).length,
      writeCount: Object.keys(r.sendbyte_dataitems || {}).length,
    }));
    return {
      href: record.href,
      total: filtered.length,
      totalUnfiltered: all.length,
      offset,
      limit,
      requests: page,
    };
  }

  getBackupPlan(href) {
    const record = this._readEcu(href);
    const all = (record.definition.requests || []).filter((r) => r && typeof r.name === "string");
    const unique = new Map();
    let planned = 0;

    for (const request of all) {
      const sentHex = String(request.sentbytes || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
      if (!sentHex) continue;
      const service = sentHex.slice(0, 2);
      if (!BACKUP_READ_SERVICES.has(service)) continue;
      if (service === "19" && !sentHex.startsWith("1902")) continue;
      const existing = unique.get(sentHex);
      if (existing) {
        if (!existing.aliases.includes(request.name)) existing.aliases.push(request.name);
        continue;
      }
      planned++;
      unique.set(sentHex, {
        name: request.name,
        sentbytes: sentHex,
        service,
        aliases: [request.name],
      });
    }

    const requests = Array.from(unique.values()).sort(
      (a, b) => a.sentbytes.localeCompare(b.sentbytes) || a.name.localeCompare(b.name)
    );
    return {
      href: record.href,
      ecuname: record.definition.ecuname || record.href,
      totalRequests: all.length,
      planned,
      uniqueReadRequests: requests.length,
      requests,
    };
  }

  getRequest(href, requestName) {
    const record = this._readEcu(href);
    const all = record.definition.requests || [];
    const request =
      all.find((r) => r && r.name === requestName) ||
      all.find((r) => r && r.name && r.name.toLowerCase() === String(requestName || "").toLowerCase());
    if (!request) throw new Ddt4allError(`Unknown request: ${requestName}`, "DDT4ALL_UNKNOWN_REQUEST", 404);

    const data = {};
    for (const dataName of [
      ...Object.keys(request.sendbyte_dataitems || {}),
      ...Object.keys(request.receivebyte_dataitems || {}),
    ]) {
      const dataKey = findKey(record.definition.data || {}, dataName);
      if (dataKey) data[dataKey] = record.definition.data[dataKey];
    }

    return {
      href: record.href,
      request: sanitizeRequest(request),
      data,
      inputs: Object.entries(request.sendbyte_dataitems || {}).map(([name, item]) => {
        const dataKey = findKey(record.definition.data || {}, name);
        return { name, item, data: dataKey ? record.definition.data[dataKey] : null };
      }),
      receive: Object.entries(request.receivebyte_dataitems || {}).map(([name, item]) => {
        const dataKey = findKey(record.definition.data || {}, name);
        return { name, item, data: dataKey ? record.definition.data[dataKey] : null };
      }),
    };
  }

  getGraphic(name) {
    const zip = this._ensureArchive();
    const entry = zip.resolveGraphic(name);
    if (!entry) return null;
    const data = zip.read(entry);
    if (!data) return null;
    let contentType = "application/octet-stream";
    if (/\.gif$/i.test(entry)) contentType = "image/gif";
    else if (/\.png$/i.test(entry)) contentType = "image/png";
    else if (/\.jpe?g$/i.test(entry)) contentType = "image/jpeg";
    return { entry, data, contentType };
  }

  getDefinition(href) {
    return this._readDefinition(href);
  }

  close() {
    if (this.zip) this.zip.close();
    this.zip = null;
    this.rawCache.clear();
    this.metaCache.clear();
    this.definitionCache.clear();
    this.addressing = null;
  }
}

module.exports = {
  Ddt4allCatalog,
  Ddt4allError,
  normalizeCanId,
  canIdHex,
  sanitizeRequest,
};
