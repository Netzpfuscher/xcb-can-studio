#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const { SlcanAdapter, scanSerialPorts } = require("./lib/slcanAdapter");
const { CandlelightAdapter, scanCandlelightDevices } = require("./lib/candlelightAdapter");
const { VirtualAdapter } = require("./lib/virtualAdapter");
const { DumpRecorder } = require("./lib/recorder");
const { LogReplayer } = require("./lib/replayer");

const PUBLIC_DIR = path.join(__dirname, "public");
const WORKSPACE_DIR = path.resolve(__dirname, "..");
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

const ALLOWED_EXTS = new Set([".asc", ".log", ".trc", ".candump", ".dbc"]);

// Global active adapter, recorder, replayer & SSE clients
let activeAdapter = null;
const recorder = new DumpRecorder(WORKSPACE_DIR);
const replayer = new LogReplayer(WORKSPACE_DIR);
const sseClients = new Set();
let frameBatch = [];
let frameStats = { rxTotal: 0, fdTotal: 0, txTotal: 0 };

replayer.on("status", (st) => broadcastSse("replay", st));
replayer.on("log", (log) => broadcastSse("log", log));

setInterval(() => {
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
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
        const fullPath = path.join(WORKSPACE_DIR, base);
        if (!fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: "File not found" });
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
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
            label: "Virtual CANable 2.5 (Classic + CAN-FD Simulator)",
            detail: "160 MHz STM32G431 Sim | Generates Classic + 64B CAN-FD",
          },
        ];
        return sendJson(res, 200, {
          platform: process.platform,
          slcan: slcanPorts,
          candlelight: candleDevs,
          virtual: virtualDevs,
        });
      }

      if (req.method === "GET" && pathname === "/api/adapter/status") {
        return sendJson(res, 200, getAdapterSnapshot());
      }

      if (req.method === "POST" && pathname === "/api/adapter/connect") {
        const body = await readJsonBody(req);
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
        const info = await adapter.connect(body.target);
        activeAdapter = adapter;
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, info, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/disconnect") {
        replayer.stop();
        if (recorder.active) recorder.stop();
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
        frameStats = { rxTotal: 0, fdTotal: 0, txTotal: 0 };
        const timings = await activeAdapter.configureAndStart(body);
        const snap = getAdapterSnapshot();
        broadcastSse("snapshot", snap);
        return sendJson(res, 200, { ok: true, timings, snapshot: snap });
      }

      if (req.method === "POST" && pathname === "/api/adapter/stop") {
        if (!activeAdapter?.connected) return sendJson(res, 400, { error: "No adapter connected" });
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
        const st = recorder.start({ format: body.format || "candump", fileName: body.fileName || "" });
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
  if (activeAdapter) await activeAdapter.disconnect();
  process.exit(0);
});

start(DEFAULT_PORT);
