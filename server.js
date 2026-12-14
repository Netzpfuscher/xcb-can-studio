#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { URL } = require("url");

const { SlcanAdapter, scanSerialPorts, releaseStaleWindowsSerialBridges } = require("./lib/slcanAdapter");
const { CandlelightAdapter, scanCandlelightDevices } = require("./lib/candlelightAdapter");
const { VirtualAdapter } = require("./lib/virtualAdapter");
const { DumpRecorder } = require("./lib/recorder");
const { LogReplayer } = require("./lib/replayer");
const { ObdInterface } = require("./lib/obd/obdInterface");
const { Ddt4allService, Ddt4allError } = require("./lib/ddt4all/service");
const { createVirtualEcus } = require("./lib/ddt4all/virtualEcus");

const PUBLIC_DIR = path.join(__dirname, "public");
const PROJECT_DBC_PATH = path.join(__dirname, "workspace", "megane-etech-xcb.dbc");
const PROJECT_WORKSPACE_DIR = path.join(__dirname, "workspace");
const RELEASE_WORKSPACE_DIR = path.join(__dirname, "..", "workspace");
const DEFAULT_WORKSPACE_DIR = fs.existsSync(PROJECT_WORKSPACE_DIR)
  ? PROJECT_WORKSPACE_DIR
  : fs.existsSync(RELEASE_WORKSPACE_DIR)
  ? RELEASE_WORKSPACE_DIR
  : path.resolve(__dirname, "..");
const WORKSPACE_DIR = process.env.XCB_WORKSPACE_DIR
  ? path.resolve(process.env.XCB_WORKSPACE_DIR)
  : DEFAULT_WORKSPACE_DIR;
const BACKUP_DIR = path.join(WORKSPACE_DIR, "ecu-backups");
try {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
} catch {}
const LAYOUTS_FILE = path.join(__dirname, "xcb-layouts.json");
const SHORTCUTS_FILE = path.join(__dirname, "xcb-shortcuts.json");
const DEFAULT_PORT = Number(process.env.PORT || 3456);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const ALLOWED_EXTS = new Set([".asc", ".log", ".trc", ".candump", ".blf", ".dbc"]);

// Global active adapter, recorder, replayer, OBD interface & SSE clients
let activeAdapter = null;
let activeObd = null;
let activeBusConfig = null;
let virtualEcus = [];
const ddt4all = new Ddt4allService({
  getAdapter: () => activeAdapter,
  getObd: () => activeObd,
  zipPath: path.join(__dirname, "ecu_def", "ecu.zip"),
});
function destroyVirtualEcus() {
  for (const ecu of virtualEcus) {
    try {
      ecu.destroy();
    } catch {}
  }
  virtualEcus = [];
}

function getVirtualEcusInfo() {
  return virtualEcus.map((ecu) => {
    try {
      return ecu.getInfo();
    } catch {
      return null;
    }
  }).filter(Boolean);
}

const recorder = new DumpRecorder(WORKSPACE_DIR);
const replayer = new LogReplayer(WORKSPACE_DIR);
const sseClients = new Set();
let frameBatch = [];
let frameStats = { rxTotal: 0, fdTotal: 0, txTotal: 0 };

replayer.on("status", (st) => broadcastSse("replay", st));
replayer.on("log", (log) => broadcastSse("log", log));

const frameFlushTimer = setInterval(() => {
  if (frameBatch.length === 0 || sseClients.size === 0) {
    frameBatch = [];
    return;
  }
  const payload = `event: frames\ndata: ${JSON.stringify(frameBatch)}\n\n`;
  frameBatch = [];
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {}
  }
}, 20);
// Keep tests and short-lived CLI imports from hanging on this timer.
frameFlushTimer.unref?.();

function broadcastSse(event, data) {
  if (sseClients.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {}
  }
}

function attachAdapterEvents(adapter) {
  adapter.on("frame", (frame) => {
    frameStats.rxTotal++;
    if (frame.fdf) frameStats.fdTotal++;
    if (recorder.active) recorder.writeFrame(frame);
    frameBatch.push(frame);
  });
  adapter.on("status", (st) => {
    broadcastSse("status", {
      busStatus: st,
      stats: frameStats,
      recorder: recorder.getStatus(),
    });
  });
  adapter.on("log", (log) => {
    broadcastSse("log", log);
  });
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendJsonMaybeGzip(req, res, status, data) {
  const body = JSON.stringify(data);
  const acceptsGzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
  if (acceptsGzip && body.length > 1024) {
    const compressed = zlib.gzipSync(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": compressed.length,
      "Cache-Control": "no-store",
    });
    res.end(compressed);
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function listWorkspaceFiles() {
  const entries = fs.readdirSync(WORKSPACE_DIR, { withFileTypes: true });
  const traces = [];
  const dbcs = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) continue;
    const stat = fs.statSync(path.join(WORKSPACE_DIR, ent.name));
    const item = { name: ent.name, size: stat.size, mtime: stat.mtime.toISOString() };
    if (ext === ".dbc") dbcs.push(item);
    else traces.push(item);
  }
  // The tracked XCB DBC lives at the project root; expose it through the same
  // DBC picker without duplicating the file in the (git-ignored) workspace.
  const projectDbcName = path.basename(PROJECT_DBC_PATH);
  if (fs.existsSync(PROJECT_DBC_PATH) && !dbcs.some((item) => item.name === projectDbcName)) {
    const stat = fs.statSync(PROJECT_DBC_PATH);
    dbcs.push({ name: projectDbcName, size: stat.size, mtime: stat.mtime.toISOString(), project: true });
  }
  traces.sort((a, b) => a.name.localeCompare(b.name));
  dbcs.sort((a, b) => a.name.localeCompare(b.name));
  return { workspaceDir: WORKSPACE_DIR, traces, dbcs };
}

function getAdapterSnapshot() {
  return {
    connected: Boolean(activeAdapter?.connected),
    streaming: Boolean(activeAdapter?.streaming),
    transport: activeAdapter?.transport || null,
    info: activeAdapter?.info || null,
    busStatus: activeAdapter?.busStatus || { state: "Stopped", busLoadPct: 0, rxErr: 0, txErr: 0, lastError: "" },
    fdEnabled: Boolean(activeAdapter?.enableFd),
    busConfig: activeBusConfig,
    virtualEcus: getVirtualEcusInfo(),
    stats: frameStats,
    recorder: recorder.getStatus(),
    replay: replayer.getStatus(),
    platform: process.platform,
  };
}

function loadLayouts() {
  try {
    if (!fs.existsSync(LAYOUTS_FILE)) return {};
    return JSON.parse(fs.readFileSync(LAYOUTS_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function saveLayouts(obj) {
  fs.writeFileSync(LAYOUTS_FILE, JSON.stringify(obj, null, 2), "utf8");
}

function loadShortcuts() {
  try {
    if (!fs.existsSync(SHORTCUTS_FILE)) return null;
    return JSON.parse(fs.readFileSync(SHORTCUTS_FILE, "utf8"));
  } catch {
    return null;
  }
}

function saveShortcuts(obj) {
  fs.writeFileSync(SHORTCUTS_FILE, JSON.stringify(obj, null, 2), "utf8");
}

function createServer() {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;

    try {
      // --- Workspace Files ---
      if (req.method === "GET" && pathname === "/api/workspace-files") {
        return sendJson(res, 200, listWorkspaceFiles());
      }

      if (req.method === "GET" && pathname === "/api/workspace-file") {
        const name = reqUrl.searchParams.get("name") || "";
        const base = path.basename(name);
        const ext = path.extname(base).toLowerCase();
        if (!base || base !== name || !ALLOWED_EXTS.has(ext)) {
          return sendJson(res, 400, { error: "Invalid file name" });
        }
        let fullPath = path.join(WORKSPACE_DIR, base);
        if (!fs.existsSync(fullPath) && base === path.basename(PROJECT_DBC_PATH) && fs.existsSync(PROJECT_DBC_PATH)) {
          fullPath = PROJECT_DBC_PATH;
        }
        if (!fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: "File not found" });
        }
        res.writeHead(200, {
          "Content-Type": ext === ".blf" ? "application/octet-stream" : "text/plain; charset=utf-8",
        });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/workspace-save-dbc") {
        const body = await readJsonBody(req);
        const base = path.basename(String(body.fileName || "")).replace(/[^a-zA-Z0-9._-]/g, "_");
        if (!base || !base.toLowerCase().endsWith(".dbc")) {
          return sendJson(res, 400, { error: "Filename must end with .dbc" });
        }
        if (typeof body.content !== "string" || !body.content.trim()) {
          return sendJson(res, 400, { error: "Empty DBC content" });
        }
        const fullPath = path.join(WORKSPACE_DIR, base);
        fs.writeFileSync(fullPath, body.content, "utf8");
        return sendJson(res, 200, { ok: true, fileName: base, files: listWorkspaceFiles() });
      }

      // --- SSE Live Stream ---
      if (req.method === "GET" && pathname === "/api/live/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(getAdapterSnapshot())}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      // --- Adapter Scan & Status ---
      if (req.method === "GET" && pathname === "/api/adapter/scan") {
        const transport = reqUrl.searchParams.get("transport") || "all";
        const [slcanPorts, candleDevs] = await Promise.all([
          transport === "slcan" || transport === "all" ? scanSerialPorts() : Promise.resolve([]),
          transport === "candlelight" || transport === "all" ? scanCandlelightDevices() : Promise.resolve([]),
        ]);
        const virtualDevs = [
          {
            id: "virtual:0",
            path: "virtual://xcb-canfd",
            label: "Virtual CANable 2.5 (Classic + CAN-FD + Virtual ECUs)",
            detail: "160 MHz STM32G431 Sim | Classic + 64B CAN-FD | DDT4all ECUs: BCM, ESC, BMS, Camera, Audio, HVAC + OBD-II ECM",
          },
        ];
        return sendJson(res, 200, {
          platform: process.platform,
          slcan: slcanPorts,
          candlelight: candleDevs,
          virtual: virtualDevs,
        });
      }

      if (req.method === "POST" && pathname === "/api/adapter/release-serial") {
        if (process.platform !== "win32") {
          return sendJson(res, 400, { error: "Releasing a Windows COM port is only available on Windows" });
        }
        if (activeAdapter?.connected) {
          return sendJson(res, 400, { error: "Disconnect the active adapter before releasing stale COM bridges" });
        }
        try {
          const result = await releaseStaleWindowsSerialBridges();
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, 500, { error: `Cannot release COM bridges: ${err.message}` });
        }
      }

      if (req.method === "GET" && pathname === "/api/adapter/status") {
        return sendJson(res, 200, getAdapterSnapshot());
      }

      if (req.method === "POST" && pathname === "/api/adapter/connect") {
        const body = await readJsonBody(req);
        ddt4all.reset();
        destroyVirtualEcus();
        activeBusConfig = null;
        if (activeObd) {
          activeObd.destroy();
          activeObd = null;
        }
        if (activeAdapter) {
          await activeAdapter.disconnect();
          activeAdapter = null;
        }
        frameStats = { rxTotal: 0, fdTotal: 0, txTotal: 0 };

        const transport = body.transport || "slcan";
        let adapter;
        if (transport === "slcan") adapter = new SlcanAdapter();
        else if (transport === "candlelight") adapter = new CandlelightAdapter();
        else if (transport === "virtual") adapter = new VirtualAdapter();
        else return sendJson(res, 400, { error: `Unknown transport: ${transport}` });

        attachAdapterEvents(adapter);
        let info;
        try {
          info = await adapter.connect(body.target);
        } catch (err) {
          try {
            await adapter.disconnect();
          } catch {}
          return sendJson(res, 500, { error: err.message, code: err.code || "ADAPTER_CONNECT_FAILED" });
        }
        activeAdapter = adapter;
        activeObd = new ObdInterface(adapter, { fdf: Boolean(info?.supportsFd), txDl: info?.supportsFd ? 64 : 8 });
        if (transport === "virtual") {
          try {
            virtualEcus = createVirtualEcus(adapter, {
              catalog: ddt4all.getCatalog(),
              logger: (message) => {
                console.log(message);
                broadcastSse("log", { level: "info", message });
              },
            });
          } catch (err) {
            virtualEcus = [];
            console.error(`Cannot create virtual ECUs: ${err.message}`);
          }
        }
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, info, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/disconnect") {
        ddt4all.reset();
        destroyVirtualEcus();
        activeBusConfig = null;
        replayer.stop();
        if (recorder.active) recorder.stop();
        if (activeObd) {
          activeObd.destroy();
          activeObd = null;
        }
        if (activeAdapter) {
          await activeAdapter.disconnect();
          activeAdapter = null;
        }
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/start") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
        const body = await readJsonBody(req);
        ddt4all.reset();
        frameStats = { rxTotal: 0, fdTotal: 0, txTotal: 0 };
        const timings = await activeAdapter.configureAndStart(body);
        activeBusConfig = {
          nominalBitrate: Number(body.nominalBitrate) || 500000,
          enableFd: Boolean(body.enableFd),
          dataBitrate: body.enableFd ? Number(body.dataBitrate) || 2000000 : null,
          mode: body.mode || "normal",
        };
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, timings, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/stop") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
        ddt4all.reset();
        replayer.stop();
        await activeAdapter.stop();
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/identify") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
        const body = await readJsonBody(req);
        await activeAdapter.identify(body.blink !== false);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/adapter/termination") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
        if (typeof activeAdapter.setTermination !== "function") {
          return sendJson(res, 400, { error: "Termination toggle not supported on this transport" });
        }
        const body = await readJsonBody(req);
        await activeAdapter.setTermination(Boolean(body.enable));
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/adapter/recover") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
        if (typeof activeAdapter.recoverBusOff === "function") await activeAdapter.recoverBusOff();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/api/adapter/send") {
        if (!activeAdapter?.streaming) return sendJson(res, 400, { error: "Adapter must be streaming to send frames" });
        const body = await readJsonBody(req);
        await activeAdapter.sendFrame(body);
        frameStats.txTotal++;
        return sendJson(res, 200, { ok: true, stats: frameStats });
      }

      // --- Live Recorder ---
      if (req.method === "POST" && pathname === "/api/record/start") {
        const body = await readJsonBody(req);
        const st = recorder.start({ format: body.format || "blf", fileName: body.fileName || "" });
        broadcastSse("snapshot", getAdapterSnapshot());
        return sendJson(res, 200, { ok: true, recorder: st });
      }

      if (req.method === "POST" && pathname === "/api/record/pause") {
        const st = recorder.pause();
        broadcastSse("snapshot", getAdapterSnapshot());
        return sendJson(res, 200, { ok: true, recorder: st });
      }

      if (req.method === "POST" && pathname === "/api/record/resume") {
        const st = recorder.resume();
        broadcastSse("snapshot", getAdapterSnapshot());
        return sendJson(res, 200, { ok: true, recorder: st });
      }

      if (req.method === "POST" && pathname === "/api/record/marker") {
        const body = await readJsonBody(req);
        const marker = recorder.injectMarker(body.label || "");
        broadcastSse("marker", marker);
        broadcastSse("snapshot", getAdapterSnapshot());
        return sendJson(res, 200, { ok: true, marker });
      }

      if (req.method === "POST" && pathname === "/api/record/stop") {
        const st = recorder.stop();
        broadcastSse("snapshot", getAdapterSnapshot());
        return sendJson(res, 200, { ok: true, recorder: st, files: listWorkspaceFiles() });
      }

      // --- Log Replay ---
      if (req.method === "GET" && pathname === "/api/replay/status") {
        return sendJson(res, 200, replayer.getStatus());
      }

      if (req.method === "POST" && pathname === "/api/replay/start") {
        if (!activeAdapter?.streaming) {
          return sendJson(res, 400, { error: "Adapter must be open and streaming before replaying a log" });
        }
        const body = await readJsonBody(req);
        const st = replayer.start({
          fileName: body.fileName,
          speed: body.speed,
          loop: body.loop,
          filterIds: body.filterIds || [],
          getAdapter: () => activeAdapter,
        });
        broadcastSse("replay", st);
        return sendJson(res, 200, { ok: true, replay: st });
      }

      if (req.method === "POST" && pathname === "/api/replay/pause") {
        return sendJson(res, 200, { ok: true, replay: replayer.pause() });
      }

      if (req.method === "POST" && pathname === "/api/replay/resume") {
        return sendJson(res, 200, { ok: true, replay: replayer.resume() });
      }

      if (req.method === "POST" && pathname === "/api/replay/stop") {
        return sendJson(res, 200, { ok: true, replay: replayer.stop() });
      }

      // --- Saved Layouts ---
      if (req.method === "GET" && pathname === "/api/layouts") {
        return sendJson(res, 200, { layouts: loadLayouts() });
      }

      if (req.method === "POST" && pathname === "/api/layouts") {
        const body = await readJsonBody(req);
        const layouts = loadLayouts();
        if (body.action === "delete" && body.name) {
          delete layouts[body.name];
        } else if (body.name && body.layout) {
          layouts[String(body.name).trim()] = body.layout;
        } else {
          return sendJson(res, 400, { error: "Invalid layout payload" });
        }
        saveLayouts(layouts);
        return sendJson(res, 200, { ok: true, layouts });
      }

      // --- Keyboard Shortcuts ---
      if (req.method === "GET" && pathname === "/api/shortcuts") {
        return sendJson(res, 200, { shortcuts: loadShortcuts() });
      }

      if (req.method === "POST" && pathname === "/api/shortcuts") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.shortcuts)) {
          return sendJson(res, 400, { error: "Invalid shortcuts payload" });
        }
        saveShortcuts(body.shortcuts);
        return sendJson(res, 200, { ok: true, shortcuts: body.shortcuts });
      }

      // --- OBD-II / UDS / ISO-TP Diagnostics Interface ---
      if (req.method === "GET" && pathname === "/api/obd/status") {
        return sendJson(res, 200, {
          ready: Boolean(activeAdapter?.streaming && activeObd),
          config: activeObd ? activeObd.getConfig() : null,
        });
      }

      if (pathname.startsWith("/api/obd/") && req.method === "POST") {
        if (!activeObd || !activeAdapter?.connected) {
          return sendJson(res, 400, { error: "No CAN adapter connected" });
        }
        const body = await readJsonBody(req);

        if (pathname === "/api/obd/configure") {
          return sendJson(res, 200, { ok: true, config: activeObd.configure(body) });
        }
        if (!activeAdapter.streaming) {
          return sendJson(res, 400, { error: "CAN adapter bus must be started (streaming) before OBD requests" });
        }
        if (pathname === "/api/obd/scan-ecus") {
          const ecus = await activeObd.scanEcus(body);
          return sendJson(res, 200, { ok: true, ecus });
        }
        if (pathname === "/api/obd/request") {
          const txId = Number(body.txId ?? activeObd.config.txId);
          const rxId = Number(body.rxId ?? activeObd.config.rxId);
          const pdu = Buffer.from(String(body.pduHex || "").replace(/[^0-9a-fA-F]/g, ""), "hex");
          const resp = await activeObd.uds.rawRequest(txId, rxId, pdu, body);
          return sendJson(res, 200, {
            ok: true,
            canId: resp.canId,
            fdf: resp.fdf,
            pduHex: resp.pdu.toString("hex").toUpperCase(),
          });
        }
        if (pathname === "/api/obd/read-did") {
          const txId = Number(body.txId ?? activeObd.config.txId);
          const rxId = Number(body.rxId ?? activeObd.config.rxId);
          const dids = (Array.isArray(body.dids) ? body.dids : [body.did]).map((d) =>
            typeof d === "string" ? parseInt(d.replace(/^0x/i, ""), 16) : Number(d)
          );
          const out = await activeObd.uds.readDataByIdentifier(txId, rxId, dids, body);
          return sendJson(res, 200, { ok: true, items: out.items, pduHex: out.raw.toString("hex").toUpperCase() });
        }
        if (pathname === "/api/obd/read-dtcs") {
          const txId = Number(body.txId ?? activeObd.config.txId);
          const rxId = Number(body.rxId ?? activeObd.config.rxId);
          const out = await activeObd.uds.readDtcByStatusMask(txId, rxId, body.statusMask ?? 0xff, body);
          return sendJson(res, 200, { ok: true, ...out, raw: out.raw.toString("hex").toUpperCase() });
        }
        if (pathname === "/api/obd/clear-dtcs") {
          const txId = Number(body.txId ?? activeObd.config.txId);
          const rxId = Number(body.rxId ?? activeObd.config.rxId);
          const out = await activeObd.uds.clearDiagnosticInformation(txId, rxId, body.group ?? 0xffffff, body);
          return sendJson(res, 200, { ok: true, cleared: out.cleared });
        }
        if (pathname === "/api/obd/tester-present") {
          const txId = Number(body.txId ?? activeObd.config.txId);
          const rxId = Number(body.rxId ?? activeObd.config.rxId);
          if (body.action === "start") {
            activeObd.uds.startTesterPresent(txId, body.suppressResponse === false ? rxId : null, body.intervalMs ?? 2000, body.suppressResponse !== false, body);
            return sendJson(res, 200, { ok: true, testerPresentActive: true });
          }
          if (body.action === "stop") {
            activeObd.uds.stopTesterPresent();
            return sendJson(res, 200, { ok: true, testerPresentActive: false });
          }
          const out = await activeObd.uds.testerPresent(txId, rxId, Boolean(body.suppressResponse), body);
          return sendJson(res, 200, { ok: true, ...out });
        }
      }

      // --- DDT4all ECU database & diagnostic layout interface ---
      if (pathname.startsWith("/api/ddt4all/")) {
        try {
          const catalog = ddt4all.getCatalog();

          if (req.method === "GET" && pathname === "/api/ddt4all/status") {
            return sendJsonMaybeGzip(req, res, 200, {
              ...ddt4all.status(),
              adapter: {
                connected: Boolean(activeAdapter?.connected),
                streaming: Boolean(activeAdapter?.streaming),
                fdEnabled: Boolean(activeAdapter?.enableFd),
                busConfig: activeBusConfig,
                virtualEcus: getVirtualEcusInfo(),
              },
            });
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/cars") {
            return sendJsonMaybeGzip(req, res, 200, { cars: catalog.listCars() });
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/ecus") {
            const car = reqUrl.searchParams.get("car") || "";
            return sendJsonMaybeGzip(req, res, 200, { car, ecus: catalog.listEcus(car) });
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/scan-targets") {
            const car = reqUrl.searchParams.get("car") || "";
            const scan = catalog.listScanTargets(car);
            const virtualHrefs = new Set(virtualEcus.map((ecu) => ecu.href).filter(Boolean));
            for (const target of scan.targets || []) {
              for (const ecu of target.ecus || []) {
                if (virtualHrefs.has(ecu.href)) ecu.virtual = true;
              }
              target.ecus.sort((a, b) => Number(Boolean(b.virtual)) - Number(Boolean(a.virtual)));
            }
            scan.virtualEcus = getVirtualEcusInfo();
            return sendJsonMaybeGzip(req, res, 200, scan);
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/scan-identify") {
            const body = await readJsonBody(req);
            const hrefs = Array.isArray(body.hrefs) ? body.hrefs : [];
            return sendJsonMaybeGzip(
              req,
              res,
              200,
              await ddt4all.identifyAddress({ ...body, hrefs })
            );
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/scan-probe") {
            const body = await readJsonBody(req);
            return sendJsonMaybeGzip(req, res, 200, await ddt4all.probeAddress(body));
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/ecu") {
            return sendJsonMaybeGzip(req, res, 200, catalog.getEcu(reqUrl.searchParams.get("href")));
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/screen") {
            return sendJsonMaybeGzip(
              req,
              res,
              200,
              catalog.getScreen(reqUrl.searchParams.get("href"), reqUrl.searchParams.get("name"))
            );
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/requests") {
            return sendJsonMaybeGzip(
              req,
              res,
              200,
              catalog.listRequests(reqUrl.searchParams.get("href"), {
                search: reqUrl.searchParams.get("search") || "",
                offset: reqUrl.searchParams.get("offset") || 0,
                limit: reqUrl.searchParams.get("limit") || 100,
              })
            );
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/backup-plan") {
            return sendJsonMaybeGzip(
              req,
              res,
              200,
              catalog.getBackupPlan(reqUrl.searchParams.get("href"))
            );
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/backup-file") {
            const name = reqUrl.searchParams.get("name") || "";
            const base = path.basename(name);
            const ext = path.extname(base).toLowerCase();
            if (!base || base !== name || !["json", "txt"].includes(ext.slice(1))) {
              return sendJson(res, 400, { error: "Invalid backup file name" });
            }
            const fullPath = path.join(BACKUP_DIR, base);
            if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
              return sendJson(res, 404, { error: "Backup file not found" });
            }
            res.writeHead(200, {
              "Content-Type": ext === ".json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
              "Content-Disposition": `attachment; filename="${base.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
            });
            fs.createReadStream(fullPath).pipe(res);
            return;
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/backup-save") {
            const body = await readJsonBody(req, 32 * 1024 * 1024);
            const base = path.basename(String(body.baseName || ""))
              .replace(/[^a-zA-Z0-9._-]/g, "_")
              .replace(/\.(json|txt)$/i, "");
            if (!base) return sendJson(res, 400, { error: "A backup file name is required" });
            fs.mkdirSync(BACKUP_DIR, { recursive: true });
            const files = [];
            for (const [kind, content] of [
              ["json", body.json],
              ["pyren", body.pyren],
            ]) {
              if (typeof content !== "string" || !content) continue;
              const fileName = `${base}.${kind === "json" ? "json" : "txt"}`;
              const fullPath = path.join(BACKUP_DIR, fileName);
              fs.writeFileSync(fullPath, content, "utf8");
              files.push({
                kind,
                name: fileName,
                size: fs.statSync(fullPath).size,
                url: `/api/ddt4all/backup-file?name=${encodeURIComponent(fileName)}`,
              });
            }
            return sendJsonMaybeGzip(req, res, 200, {
              ok: files.length > 0,
              folder: BACKUP_DIR,
              files,
            });
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/request") {
            return sendJsonMaybeGzip(
              req,
              res,
              200,
              catalog.getRequest(reqUrl.searchParams.get("href"), reqUrl.searchParams.get("name"))
            );
          }

          if (req.method === "GET" && pathname === "/api/ddt4all/graphic") {
            const graphic = catalog.getGraphic(reqUrl.searchParams.get("name"));
            if (!graphic) return sendJson(res, 404, { error: "Graphic not found" });
            res.writeHead(200, {
              "Content-Type": graphic.contentType,
              "Content-Length": graphic.data.length,
              "Cache-Control": "public, max-age=86400",
            });
            res.end(graphic.data);
            return;
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/session") {
            const body = await readJsonBody(req);
            if (body.action === "stop") {
              return sendJsonMaybeGzip(req, res, 200, await ddt4all.stopSession());
            }
            return sendJsonMaybeGzip(req, res, 200, await ddt4all.startSession(body));
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/read") {
            const body = await readJsonBody(req);
            return sendJsonMaybeGzip(req, res, 200, await ddt4all.read(body));
          }

          if (req.method === "POST" && pathname === "/api/ddt4all/execute") {
            const body = await readJsonBody(req);
            return sendJsonMaybeGzip(req, res, 200, await ddt4all.execute(body));
          }

          return sendJson(res, 404, { error: `Unknown DDT4all endpoint: ${pathname}` });
        } catch (err) {
          if (err instanceof Ddt4allError) {
            return sendJsonMaybeGzip(req, res, err.status, { error: err.message, code: err.code });
          }
          return sendJsonMaybeGzip(req, res, 500, { error: err.message });
        }
      }

      // --- Static files ---
      const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
      const filePath = path.join(PUBLIC_DIR, safePath);

      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });
}

function start(port) {
  const server = createServer();
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.warn(`Port ${port} is busy, trying ${port + 1}...`);
      start(port + 1);
    } else {
      console.error(err);
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`XCB CAN Studio running at http://127.0.0.1:${port}`);
    console.log(`Workspace folder: ${WORKSPACE_DIR}`);
  });
}

process.on("SIGINT", async () => {
  if (recorder.active) recorder.stop();
  destroyVirtualEcus();
  ddt4all.close();
  if (activeAdapter) await activeAdapter.disconnect();
  process.exit(0);
});

if (require.main === module) {
  start(DEFAULT_PORT);
}

module.exports = { createServer, start, ddt4all };
