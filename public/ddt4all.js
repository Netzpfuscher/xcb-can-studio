"use strict";

/*
 * DDT4all Diagnostics — Tools tab sub-tool.
 *
 * Renders the classic DDT4all layout screens from ecu_def/ecu.zip and reads /
 * writes the values through the existing OBD/UDS/ISO-TP interface exposed by
 * server.js.  The server does the bit-field decoding so this module only deals
 * with layout and interaction.
 */

const SAFE_SIDS = new Set([
  0x01, 0x02, 0x03, 0x07, 0x09, 0x0a, 0x10, 0x12, 0x14, 0x17, 0x19, 0x1a, 0x21, 0x22, 0x23, 0x33, 0x3e,
]);

const STORE_KEY = "xcb.ddt4all.v1";
const LAYOUT_SCALE = 8;

const el = {
  protocol: document.getElementById("ddtProtocol"),
  car: document.getElementById("ddtCar"),
  ecu: document.getElementById("ddtEcu"),
  category: document.getElementById("ddtCategory"),
  screen: document.getElementById("ddtScreen"),
  autoRefresh: document.getElementById("ddtAutoRefresh"),
  refreshMs: document.getElementById("ddtRefreshMs"),
  start: document.getElementById("ddtStart"),
  stop: document.getElementById("ddtStop"),
  backup: document.getElementById("ddtBackup"),
  backupStatus: document.getElementById("ddtBackupStatus"),
  backupLinks: document.getElementById("ddtBackupLinks"),
  refreshNow: document.getElementById("ddtRefreshNow"),
  refreshStatus: document.getElementById("ddtRefreshStatus"),
  scan: document.getElementById("ddtScan"),
  scanStop: document.getElementById("ddtScanStop"),
  scanTimeout: document.getElementById("ddtScanTimeout"),
  scanIdentify: document.getElementById("ddtScanIdentify"),
  scanBadge: document.getElementById("ddtScanBadge"),
  scanProgressText: document.getElementById("ddtScanProgressText"),
  scanProgressBar: document.getElementById("ddtScanProgressBar"),
  scanBody: document.getElementById("ddtScanBody"),
  statusBadge: document.getElementById("ddtStatusBadge"),
  adapterInfo: document.getElementById("ddtAdapterInfo"),
  ecuInfo: document.getElementById("ddtEcuInfo"),
  screenTitle: document.getElementById("ddtScreenTitle"),
  screenStats: document.getElementById("ddtScreenStats"),
  layoutWrap: document.getElementById("ddtLayoutWrap"),
  empty: document.getElementById("ddtEmpty"),
  stage: document.getElementById("ddtStage"),
  screenRoot: document.getElementById("ddtScreenRoot"),
  zoom: document.getElementById("ddtZoom"),
  zoomIn: document.getElementById("ddtZoomIn"),
  zoomOut: document.getElementById("ddtZoomOut"),
  toggleExplorer: document.getElementById("ddtToggleExplorer"),
  logLayoutValues: document.getElementById("ddtLogLayoutValues"),
  explorerCard: document.getElementById("ddtExplorerCard"),
  explorerContext: document.getElementById("ddtExplorerContext"),
  explorerChangeEcu: document.getElementById("ddtExplorerChangeEcu"),
  explorerCount: document.getElementById("ddtExplorerCount"),
  explorerSearch: document.getElementById("ddtExplorerSearch"),
  explorerReload: document.getElementById("ddtExplorerReload"),
  explorerBody: document.getElementById("ddtExplorerBody"),
  explorerDetail: document.getElementById("ddtExplorerDetail"),
  log: document.getElementById("ddtLog"),
  clearLog: document.getElementById("ddtClearLog"),
};

const state = {
  cars: [],
  ecus: [],
  meta: null,
  layout: null,
  screenName: "",
  screenPxW: 0,
  screenPxH: 0,
  scale: 1,
  zoomMode: "fit",
  protocol: "can",
  autoRefresh: true,
  refreshMs: 250,
  sessionActive: false,
  sessionInfo: null,
  backuping: false,
  backupCancel: false,
  adapter: null,
  lastSessionStartAt: 0,
  sessionStartToken: 0,
  scanning: false,
  scanCancelled: false,
  scanToken: 0,
  scanTargets: [],
  scanResults: [],
  scanExpanded: new Set(),
  scanSelected: null,
  scanIdentify: true,
  scanTimeout: 150,
  pollTimer: null,
  pollGeneration: 0,
  inFlight: false,
  writeInFlight: false,
  displayBindings: [],
  // Deliberately not persisted: layout marker logging always starts off.
  logLayoutValues: false,
  layoutMarkerQueue: null,
  layoutMarkerInactiveWarned: false,
  inputBindings: [],
  buttonBindings: [],
  valueCache: new Map(),
  consecutiveErrors: 0,
  lastPollAt: 0,
  explorerRows: [],
  explorerDetail: null,
  explorerSelected: null,
  saved: {},
  ddtView: "connection",
  searching: false,
  searchTimer: null,
  carLoadToken: 0,
  ecuLoadToken: 0,
  screenLoadId: 0,
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cssColor(value, fallback = "transparent") {
  if (typeof value === "number" && Number.isFinite(value)) {
    return `#${Math.max(0, Math.min(0xffffff, value)).toString(16).padStart(6, "0")}`;
  }
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^(#|rgb|rgba|hsl|hsla|transparent|white|black|red|green|blue|yellow|gray|grey|silver|orange|purple|cyan|magenta)/i.test(text)) {
      return text;
    }
  }
  return fallback;
}

function fontCss(font) {
  const size = Number(String(font?.size ?? 8).replace(",", "."));
  const family = String(font?.name || "Arial").replace(/["\\]/g, "");
  return {
    fontFamily: `"${family}", Arial, "MS Sans Serif", sans-serif`,
    fontSize: `${Math.max(4, (size / LAYOUT_SCALE) * 14)}px`,
    fontWeight: String(font?.bold) === "1" || font?.bold === true ? "700" : "400",
    fontStyle: String(font?.italic) === "1" || font?.italic === true ? "italic" : "normal",
  };
}

function resolveKey(obj, name) {
  if (!obj || name === undefined || name === null) return null;
  const key = String(name);
  if (Object.prototype.hasOwnProperty.call(obj, key)) return key;
  const lower = key.toLowerCase();
  for (const candidate of Object.keys(obj)) {
    if (candidate.toLowerCase() === lower) return candidate;
  }
  return null;
}

function apiGet(path) {
  return fetch(path, { headers: { Accept: "application/json" } }).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  });
}

function apiPost(path, body) {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body || {}),
  }).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.code = data.code;
      throw err;
    }
    return data;
  });
}

function log(level, message) {
  if (!el.log) return;
  const line = document.createElement("div");
  line.className = `ddt-log-line ddt-log-${level || "info"}`;
  const time = new Date().toLocaleTimeString();
  line.innerHTML = `<span class="ddt-log-time">[${escapeHtml(time)}]</span> ${escapeHtml(message)}`;
  el.log.appendChild(line);
  while (el.log.children.length > 250) el.log.removeChild(el.log.firstChild);
  el.log.scrollTop = el.log.scrollHeight;
}

function setBadge(text, kind = "info") {
  if (!el.statusBadge) return;
  el.statusBadge.textContent = text;
  el.statusBadge.className = `badge badge-${kind}`;
}

function adapterLabel(adapter) {
  if (!adapter) return "Adapter: unknown";
  if (!adapter.connected) return "Adapter: not connected";
  const cfg = adapter.busConfig || {};
  const mode = cfg.mode || "normal";
  const nominal = cfg.nominalBitrate ? `${Math.round(cfg.nominalBitrate / 1000)} kbps` : "bitrate unknown";
  const dataRate = cfg.enableFd && cfg.dataBitrate ? ` · FD data ${Math.round(cfg.dataBitrate / 1000)} kbps` : "";
  return `Adapter: connected · bus ${mode} · nominal ${nominal}${dataRate} · ${adapter.streaming ? "streaming" : "stopped"}`;
}

function updateSessionButtons() {
  const busReady = Boolean(state.adapter?.connected && state.adapter?.streaming);
  const ready = busReady && Boolean(state.meta) && state.meta.supported !== false;
  if (el.start) el.start.disabled = !ready || state.sessionActive || state.scanning || state.backuping;
  if (el.stop) el.stop.disabled = !state.sessionActive || state.backuping;
  if (el.backup) {
    el.backup.disabled = !state.sessionActive || state.scanning;
    el.backup.textContent = state.backuping ? "Cancel Backup" : "Backup ECU";
  }
  if (el.scan) el.scan.disabled = !busReady || !el.car?.value || state.scanning || state.backuping;
  if (el.scanStop) el.scanStop.disabled = !state.scanning;
  if (el.scanTimeout) el.scanTimeout.disabled = state.scanning || state.backuping;
  if (el.scanIdentify) el.scanIdentify.disabled = state.scanning || state.backuping;
  if (el.car) el.car.disabled = state.backuping;
  if (el.ecu) el.ecu.disabled = state.backuping;
  if (el.protocol) el.protocol.disabled = state.backuping;
}

async function refreshAdapterStatus(showLog = false) {
  try {
    const status = await apiGet("/api/ddt4all/status");
    state.adapter = status.adapter;
    if (el.adapterInfo) {
      const lines = [adapterLabel(status.adapter)];
      if (status.adapter?.busConfig?.enableFd && state.protocol === "can") {
        lines.push("Adapter is streaming CAN-FD; Classic CAN requests will still be sent unless you select CAN-FD.");
      }
      if (state.protocol === "canfd" && status.adapter?.connected && status.adapter?.fdEnabled === false) {
        lines.push("CAN-FD is selected but the adapter was not started with a CAN-FD data bitrate.");
      }
      if (status.session) {
        lines.push(
          `Server session: ${status.session.ecuname} · ${status.session.sessionCommandHex || "no session command"} · tester ${status.session.testerPresentHex}`
        );
      }
      if (status.adapter?.virtualEcus?.length) {
        lines.push(`Virtual ECUs: ${status.adapter.virtualEcus.map((ecu) => `${ecu.name} (${ecu.txIdHex || "?"} ← ${ecu.rxIdHex || "?"})`).join(" · ")}`);
      }
      el.adapterInfo.textContent = lines.join("\n");
    }

    if (
      state.sessionActive &&
      !status.session &&
      Date.now() - state.lastSessionStartAt > 4000
    ) {
      state.sessionActive = false;
      state.sessionInfo = null;
      stopPollTimer();
      state.pollGeneration++;
      updateSessionButtons();
      log("warn", "The server-side diagnostic session ended (adapter restarted or server reset). Start it again to resume polling.");
    }

    if (!status.adapter?.connected) {
      if (state.scanning) cancelScan(false);
      if (state.sessionActive) await stopSession(false, "Adapter disconnected");
      setBadge("Adapter offline", "err");
    } else if (!status.adapter?.streaming) {
      if (state.scanning) cancelScan(false);
      if (state.sessionActive) await stopSession(false, "Bus stopped");
      setBadge("Bus stopped", "warn");
    } else if (state.sessionActive) {
      setBadge(state.protocol === "canfd" ? "Session · CAN-FD" : "Session · CAN", "ok");
    } else if (state.protocol === "canfd" && status.adapter?.fdEnabled === false) {
      setBadge("CAN-FD not enabled", "warn");
    } else {
      setBadge(state.protocol === "canfd" ? "Ready · CAN-FD" : "Ready · CAN", "info");
    }
    updateSessionButtons();
    if (showLog) log("debug", adapterLabel(status.adapter));
  } catch (err) {
    setBadge("Server error", "err");
    if (showLog) log("error", `Adapter status failed: ${err.message}`);
  }
}

function setScanBadge(text, kind = "info") {
  if (!el.scanBadge) return;
  el.scanBadge.textContent = text;
  el.scanBadge.className = `badge badge-${kind}`;
}

function clearScanResults(message) {
  state.scanTargets = [];
  state.scanResults = [];
  state.scanExpanded.clear();
  if (el.scanBody) {
    el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">No scan run yet.</td></tr>`;
  }
  if (el.scanProgressText) {
    el.scanProgressText.innerHTML = message || "Select a car, then click <strong>Scan ECUs</strong>.";
  }
  if (el.scanProgressBar) el.scanProgressBar.style.width = "0%";
  setScanBadge("Idle", "info");
  updateSessionButtons();
}

function scanGroupKey(row) {
  return `${row.txIdHex}:${row.rxIdHex}:${row.ext ? 1 : 0}`;
}

function scanGroups() {
  const groups = new Map();
  for (const row of state.scanResults) {
    const key = row.groupKey || scanGroupKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function scanRowSort(a, b) {
  const rank = { exact: 0, approximate: 1, unverified: 2, none: 3 };
  const aRank = a.href === null ? -1 : rank[a.matchKind] ?? 4;
  const bRank = b.href === null ? -1 : rank[b.matchKind] ?? 4;
  if (aRank !== bRank) return aRank - bRank;
  const aScore = a.matchScore ?? a.matchDelta ?? Number.MAX_SAFE_INTEGER;
  const bScore = b.matchScore ?? b.matchDelta ?? Number.MAX_SAFE_INTEGER;
  if (aScore !== bScore) return aScore - bScore;
  return String(a.ecuname || "").localeCompare(String(b.ecuname || ""));
}

function closestScanRow(rows) {
  const sorted = rows.slice().sort(scanRowSort);
  return sorted[0] || null;
}

function visibleScanResults() {
  const rows = [];
  for (const [groupKey, groupRows] of scanGroups()) {
    if (state.scanExpanded.has(groupKey)) {
      rows.push(...groupRows.slice().sort(scanRowSort));
    } else {
      const closest = closestScanRow(groupRows);
      if (closest) rows.push(closest);
    }
  }
  return rows;
}

function scanFitCell(row, context = {}) {
  const kind = row.matchKind || "unverified";
  const info = row.identity
    ? `Diag ${row.identity.diagVersion} · ${row.identity.supplier} · Soft ${row.identity.soft} · Version ${row.identity.version}`
    : "";
  const groupSize = Number(context.groupSize) || 1;
  const expandable = groupSize > 1;
  const expanded = Boolean(context.expanded);
  const chevron = expandable ? (expanded ? " ▾" : " ▸") : "";
  if (kind === "exact") {
    const count = Number(context.exactCount) || 1;
    const baseClass = "ddt-pill exact";
    if (expandable) {
      return `<button type="button" class="${baseClass} scan-fit-toggle" data-scan-toggle="${escapeHtml(context.groupKey)}" aria-expanded="${expanded}" title="${escapeHtml(`${info} · ${count > 1 ? `${count} definitions at this address share this identity; ` : ""}${expanded ? "click to collapse" : `click to show all ${groupSize} versions`}`)}">Exact${count > 1 ? ` (${count})` : ""}${chevron}</button>`;
    }
    return `<span class="${baseClass}" title="${escapeHtml(info)}">Exact${count > 1 ? ` (${count})` : ""}</span>`;
  }
  if (kind === "approximate") {
    const score = row.matchScore ?? row.matchDelta;
    const title = `${info} · definition ${row.definitionVersion || "?"}${Number.isFinite(score) ? ` · weighted distance ${score}` : ""}${expandable ? ` · ${expanded ? "click to collapse" : `click to show all ${groupSize} versions`}` : ""}`;
    const pill = `<span class="ddt-pill approx" title="${escapeHtml(title)}">~Approx</span>`;
    if (!expandable) return pill;
    return `<button type="button" class="ddt-pill approx scan-fit-toggle" data-scan-toggle="${escapeHtml(context.groupKey)}" aria-expanded="${expanded}" title="${escapeHtml(title)}">~Approx${chevron}</button>`;
  }
  if (kind === "none") {
    const title = `${info}${expandable ? ` · ${expanded ? "click to collapse" : `click to show all ${groupSize} versions`}` : ""}`;
    const pill = `<span class="ddt-pill nomatch" title="${escapeHtml(title)}">No match</span>`;
    if (!expandable) return pill;
    return `<button type="button" class="ddt-pill nomatch scan-fit-toggle" data-scan-toggle="${escapeHtml(context.groupKey)}" aria-expanded="${expanded}" title="${escapeHtml(title)}">No match${chevron}</button>`;
  }
  const title = `ECU responded, but no identification data was available${expandable ? ` · ${expanded ? "click to collapse" : `click to show all ${groupSize} versions`}` : ""}`;
  const pill = `<span class="ddt-pill unverified" title="${escapeHtml(title)}">Unverified</span>`;
  if (!expandable) return pill;
  return `<button type="button" class="ddt-pill unverified scan-fit-toggle" data-scan-toggle="${escapeHtml(context.groupKey)}" aria-expanded="${expanded}" title="${escapeHtml(title)}">Unverified${chevron}</button>`;
}

function updateScanSummary() {
  if (state.scanning || !el.scanProgressText) return;
  if (!state.scanResults.length) return;
  const groups = scanGroups();
  const visible = visibleScanResults();
  const hidden = state.scanResults.length - visible.length;
  el.scanProgressText.textContent = `${groups.size} responding address pair(s) · ${visible.length} row(s) shown · ${state.scanResults.length} version(s) total${hidden ? ` · ${hidden} collapsed` : ""}. Click Exact/~Approx under Fit to expand all versions.`;
}

function toggleScanGroup(groupKey) {
  if (state.scanExpanded.has(groupKey)) state.scanExpanded.delete(groupKey);
  else state.scanExpanded.add(groupKey);
  renderScanResults();
  updateScanSummary();
}

function renderScanResults() {
  if (!el.scanBody) return;
  const rows = visibleScanResults();
  if (!rows.length) {
    el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">No ECUs responded so far.</td></tr>`;
    return;
  }
  const groups = scanGroups();
  const exactCounts = new Map();
  for (const [key, groupRows] of groups) {
    exactCounts.set(key, groupRows.filter((row) => row.matchKind === "exact").length);
  }
  el.scanBody.innerHTML = rows
    .map((result) => {
      const groupKey = result.groupKey || scanGroupKey(result);
      const context = {
        groupKey,
        groupSize: groups.get(groupKey)?.length || 1,
        expanded: state.scanExpanded.has(groupKey),
        exactCount: exactCounts.get(groupKey) || 0,
      };
      return `<tr class="${state.scanSelected === result.href ? "selected" : ""}">
        <td>${escapeHtml(result.txIdHex)} → ${escapeHtml(result.rxIdHex)}</td>
        <td>${result.ext ? "29-bit" : "11-bit"}</td>
        <td>${result.virtual ? '<span class="ddt-pill virtual">Virtual</span> ' : ""}${escapeHtml(result.ecuname)}</td>
        <td>${escapeHtml(result.group || "")}</td>
        <td>${scanFitCell(result, context)}</td>
        <td>${result.href ? `<button class="icon-btn" data-scan-select="${escapeHtml(result.href)}">Select</button>` : "—"}</td>
      </tr>`;
    })
    .join("");
  el.scanBody.querySelectorAll("[data-scan-select]").forEach((button) => {
    button.addEventListener("click", () => selectScannedEcu(button.dataset.scanSelect));
  });
  el.scanBody.querySelectorAll("[data-scan-toggle]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleScanGroup(button.dataset.scanToggle);
    });
  });
}

function selectScannedEcu(href) {
  const option = Array.from(el.ecu.options).find((entry) => entry.value === href);
  if (!option) {
    log("warn", "That ECU definition is no longer in the selected car's ECU list.");
    return;
  }
  state.scanSelected = href;
  renderScanResults();
  el.ecu.value = href;
  el.ecu.dispatchEvent(new Event("change", { bubbles: true }));
  switchDdtView("layout");
  el.ecu.scrollIntoView({ block: "center", behavior: "smooth" });
}

function cancelScan(showLog = true) {
  state.scanCancelled = true;
  state.scanToken++;
  if (state.scanning) {
    state.scanning = false;
    setScanBadge("Stopped", "warn");
    if (el.scanBody && !state.scanResults.length) {
      el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">Scan stopped before any ECU responded.</td></tr>`;
    }
    if (showLog) log("info", "ECU scan stopped.");
    updateSessionButtons();
    if (state.sessionActive && state.autoRefresh) schedulePoll();
  }
}

async function startScan() {
  if (state.scanning) return;
  const car = el.car.value;
  if (!car) {
    log("warn", "Select a car/project before scanning.");
    return;
  }
  await refreshAdapterStatus(false);
  if (!state.adapter?.connected) {
    log("error", "No CAN adapter connected. Open Adapter Setup & Live first.");
    return;
  }
  if (!state.adapter?.streaming) {
    log("error", "The CAN bus is stopped. Start streaming in Adapter Setup & Live first.");
    return;
  }
  if (state.protocol === "canfd" && state.adapter.fdEnabled === false) {
    log("error", "CAN-FD is selected but the adapter is not streaming with a CAN-FD data bitrate.");
    return;
  }

  const token = ++state.scanToken;
  state.scanning = true;
  state.scanCancelled = false;
  state.scanResults = [];
  state.scanTargets = [];
  state.scanSelected = null;
  state.scanExpanded.clear();
  stopPollTimer();
  setScanBadge("Preparing...", "info");
  if (el.scanBody) el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">Scanning...</td></tr>`;
  if (el.scanProgressText) el.scanProgressText.textContent = "Resolving CAN request/response pairs for the selected car...";
  if (el.scanProgressBar) el.scanProgressBar.style.width = "0%";
  updateSessionButtons();

  const started = Date.now();
  let completed = 0;
  let probeErrors = 0;
  let firstProbeError = null;
  try {
    const data = await apiGet(`/api/ddt4all/scan-targets?car=${encodeURIComponent(car)}`);
    if (token !== state.scanToken) return;
    state.scanTargets = data.targets || [];
    if (data.warning) log("warn", data.warning);
    if (data.virtualEcus?.length) {
      log("info", `Virtual ECUs attached to the adapter: ${data.virtualEcus.map((ecu) => ecu.name).join(" · ")}`);
    }
    if (!state.scanTargets.length) {
      setScanBadge("No targets", "warn");
      if (el.scanProgressText) el.scanProgressText.textContent = data.warning || "No CAN address pairs are available for this car.";
      if (el.scanBody) el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">No scan targets.</td></tr>`;
      return;
    }

    const total = state.scanTargets.length;
    if (el.scanProgressText) {
      el.scanProgressText.textContent = `Scanning 0/${total} address pairs · ${data.totalEcus} ECU definitions · ${state.protocol.toUpperCase()}...`;
    }

    for (let index = 0; index < total; index++) {
      if (state.scanCancelled || token !== state.scanToken) break;
      const target = state.scanTargets[index];
      let result;
      try {
        result = await apiPost("/api/ddt4all/scan-probe", {
          txId: target.txIdHex,
          rxId: target.rxIdHex,
          ext: target.ext,
          protocol: state.protocol,
          timeoutMs: state.scanTimeout,
        });
      } catch (err) {
        result = { responded: false, error: err.message };
        if (err.code === "DDT4ALL_NO_ADAPTER" || err.code === "DDT4ALL_BUS_STOPPED" || err.code === "DDT4ALL_NO_OBD") {
          cancelScan(false);
          break;
        }
      }
      if (token !== state.scanToken) break;
      completed++;
      if (result.error && !result.timedOut) {
        probeErrors++;
        if (!firstProbeError) firstProbeError = result.error;
      }

      if (result.responded) {
        const addressHasVirtual = target.ecus.some((ecu) => ecu.virtual);
        let identification = null;
        if (state.scanIdentify) {
          try {
            identification = await apiPost("/api/ddt4all/scan-identify", {
              txId: target.txIdHex,
              rxId: target.rxIdHex,
              ext: target.ext,
              protocol: state.protocol,
              timeoutMs: Math.max(500, state.scanTimeout),
              hrefs: target.ecus.map((ecu) => ecu.href),
              project: car,
            });
          } catch (err) {
            log("warn", `Could not identify ${target.txIdHex} → ${target.rxIdHex}: ${err.message}`);
          }
        }
        if (token !== state.scanToken) break;

        const identity = identification?.identity || null;
        const matches = identification?.matches || [];
        const exact = matches.filter((entry) => entry.matchKind === "exact");
        const approximate = matches
          .filter((entry) => entry.matchKind === "approximate")
          .sort((a, b) => (a.matchScore ?? a.delta ?? Number.MAX_SAFE_INTEGER) - (b.matchScore ?? b.delta ?? Number.MAX_SAFE_INTEGER));
        const groupKey = `${target.txIdHex}:${target.rxIdHex}:${target.ext ? 1 : 0}`;
        const matchesByHref = new Map(matches.map((entry) => [entry.href, entry]));

        const pushScanResult = (ecu, extra = {}) => {
          const hrefKey = ecu.href || `__unknown__:${groupKey}`;
          if (state.scanResults.some((entry) => entry.groupKey === groupKey && entry.hrefKey === hrefKey)) return;
          state.scanResults.push({
            ...ecu,
            hrefKey,
            groupKey,
            txIdHex: target.txIdHex,
            rxIdHex: target.rxIdHex,
            ext: target.ext,
            pduHex: result.pduHex,
            nrcName: result.nrcName || null,
            identity,
            addressHasVirtual,
            ...extra,
          });
        };

        if (identity) {
          if (!exact.length && !approximate.length) {
            pushScanResult(
              { href: null, ecuname: "No matching DDT4all definition", group: identity.source || "" },
              { matchKind: "none" }
            );
          }
          // Store every definition at this address so the Fit pill can expand
          // the full version list, not just the closest result.
          for (const ecu of target.ecus) {
            const match = matchesByHref.get(ecu.href);
            pushScanResult(ecu, match
              ? {
                  matchKind: match.matchKind,
                  definitionVersion: match.definitionVersion,
                  matchDelta: match.delta,
                  matchScore: match.matchScore,
                }
              : { matchKind: "none" });
          }
        } else {
          // The ECU answered but does not provide DDT4all's identification
          // DIDs (or the user disabled version identification).
          for (const ecu of target.ecus) pushScanResult(ecu, { matchKind: "unverified" });
        }

        if (exact.length) {
          log(
            exact.length > 1 ? "warn" : "ok",
            `Found ${target.txIdHex} → ${target.rxIdHex}: ${exact.length} exact version match(es)${exact.length > 1 ? " (definitions share cumulative autoidents; choose the right variant)" : ""}`
          );
        } else if (approximate.length) {
          const bestApprox = approximate[0];
          log(
            "warn",
            `Found ${target.txIdHex} → ${target.rxIdHex}: closest version match (weighted distance ${bestApprox?.matchScore ?? bestApprox?.delta ?? "?"})`
          );
        } else if (identity) {
          log("warn", `Found ${target.txIdHex} → ${target.rxIdHex}: no matching DDT4all version`);
        } else {
          log("ok", `Found ${target.txIdHex} → ${target.rxIdHex}: identification unavailable`);
        }
        renderScanResults();
      }

      if (el.scanProgressBar) el.scanProgressBar.style.width = `${Math.round((completed / total) * 100)}%`;
      if (el.scanProgressText) {
        const visible = visibleScanResults();
        const hidden = state.scanResults.length - visible.length;
        el.scanProgressText.textContent = `Scanning ${completed}/${total} address pairs · ${visible.length} row(s) shown · ${state.scanResults.length} version(s)${hidden ? ` · ${hidden} collapsed` : ""}...`;
      }
      setScanBadge(`Scanning ${completed}/${total}`, "info");
    }

    if (token !== state.scanToken) return;
    if (!state.scanResults.length && el.scanBody) {
      el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--text-muted);">${state.scanCancelled ? "Scan stopped before any ECU responded." : "No ECUs responded."}</td></tr>`;
    }
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (state.scanCancelled) {
      setScanBadge("Stopped", "warn");
      if (el.scanProgressText) {
        el.scanProgressText.textContent = `Scan stopped after ${completed}/${state.scanTargets.length} probes · ${state.scanResults.length} ECU definition(s) matched.`;
      }
    } else {
      const visible = visibleScanResults();
      const uniqueAddresses = scanGroups().size;
      const hidden = state.scanResults.length - visible.length;
      setScanBadge(`Found ${uniqueAddresses} ECU${uniqueAddresses === 1 ? "" : "s"}`, uniqueAddresses ? "ok" : "warn");
      if (el.scanProgressText) {
        el.scanProgressText.textContent = `Scan complete in ${elapsed}s · ${uniqueAddresses} responding address pair(s) · ${visible.length} closest match(es) shown · ${state.scanResults.length} version(s)${hidden ? ` · ${hidden} collapsed` : ""}${probeErrors ? ` · ${probeErrors} probe error(s)` : ""}.`;
      }
      log(uniqueAddresses ? "ok" : "warn", `ECU scan complete: ${uniqueAddresses} responding address pair(s), ${state.scanResults.length} version(s); click Exact/~Approx under Fit to show all versions in ${elapsed}s.`);
      if (probeErrors) log("warn", `${probeErrors} scan probe(s) failed (first: ${firstProbeError}).`);
    }
  } catch (err) {
    if (token === state.scanToken) {
      setScanBadge("Scan failed", "err");
      if (el.scanProgressText) el.scanProgressText.textContent = `Scan failed: ${err.message}`;
      if (el.scanBody) el.scanBody.innerHTML = `<tr><td colspan="6" style="color:var(--red);">Scan failed: ${escapeHtml(err.message)}</td></tr>`;
      log("error", `ECU scan failed: ${err.message}`);
    }
  } finally {
    if (token === state.scanToken) {
      state.scanning = false;
      updateSessionButtons();
      if (state.sessionActive && state.autoRefresh) schedulePoll();
    }
  }
}

function loadPrefs() {
  try {
    state.saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}") || {};
  } catch {
    state.saved = {};
  }
  if (state.saved.protocol === "canfd" || state.saved.protocol === "can") state.protocol = state.saved.protocol;
  if (typeof state.saved.autoRefresh === "boolean") state.autoRefresh = state.saved.autoRefresh;
  if (state.saved.refreshMs) state.refreshMs = Number(state.saved.refreshMs) || 250;
  if (state.saved.zoom) state.zoomMode = state.saved.zoom;
  if (state.saved.scanTimeout) state.scanTimeout = Number(state.saved.scanTimeout) || 150;
  if (typeof state.saved.scanIdentify === "boolean") state.scanIdentify = state.saved.scanIdentify;
  if (["connection", "layout", "explorer"].includes(state.saved.ddtView)) state.ddtView = state.saved.ddtView;
  if (el.protocol) el.protocol.value = state.protocol;
  if (el.scanTimeout) el.scanTimeout.value = String(state.scanTimeout);
  if (el.scanIdentify) el.scanIdentify.checked = state.scanIdentify;
  if (el.logLayoutValues) el.logLayoutValues.checked = state.logLayoutValues;
  if (el.autoRefresh) el.autoRefresh.checked = state.autoRefresh;
  if (el.refreshMs) el.refreshMs.value = String(state.refreshMs);
  if (el.zoom) el.zoom.value = state.zoomMode;
}

function savePrefs(partial = {}) {
  Object.assign(state.saved, partial);
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state.saved));
  } catch {}
}

async function loadCars() {
  try {
    const data = await apiGet("/api/ddt4all/cars");
    state.cars = data.cars || [];
    if (!state.cars.length) {
      el.car.innerHTML = `<option value="">No cars in database</option>`;
      log("warn", "No CAN cars were found in ecu_def/ecu.zip.");
      return;
    }
    el.car.innerHTML = state.cars
      .map(
        (car) =>
          `<option value="${escapeHtml(car.code)}">${escapeHtml(car.name)} [${escapeHtml(car.code)}] — ${car.ecuCount} ECUs</option>`
      )
      .join("");

    const wanted = state.saved.car;
    const fallback = state.cars.find((car) => car.code === "XCB")?.code || state.cars[0].code;
    const selected = state.cars.some((car) => car.code === wanted) ? wanted : fallback;
    el.car.value = selected;
    await onCarChange();
  } catch (err) {
    log("error", `Cannot load DDT4all cars: ${err.message}`);
    el.car.innerHTML = `<option value="">Database error</option>`;
    setBadge("Database error", "err");
  }
}

async function onCarChange() {
  const code = el.car.value;
  if (!code) return;
  const loadToken = ++state.carLoadToken;
  state.ecuLoadToken++;
  savePrefs({ car: code });
  if (state.sessionActive) await stopSession(false, "Car changed");
  state.meta = null;
  state.layout = null;
  state.screenName = "";
  cancelScan(false);
  clearScanResults();
  clearScreen();
  updateExplorerContext();
  updateSessionButtons();
  el.explorerBody.innerHTML = "";
  el.explorerDetail.innerHTML = `<div style="color:var(--text-muted);">Select a request to read or write it.</div>`;
  el.explorerCount.textContent = "0 requests";
  el.ecu.innerHTML = `<option value="">Loading ECUs...</option>`;
  el.category.innerHTML = "";
  el.screen.innerHTML = "";
  try {
    const data = await apiGet(`/api/ddt4all/ecus?car=${encodeURIComponent(code)}`);
    if (loadToken !== state.carLoadToken) return;
    state.ecus = data.ecus || [];
    if (!state.ecus.length) {
      el.ecu.innerHTML = `<option value="">No CAN ECUs for this car</option>`;
      return;
    }
    if (!state.scanning && el.scanProgressText) {
      el.scanProgressText.textContent = `${code}: ${state.ecus.length} CAN ECU definition(s). Click Scan ECUs to probe all registered addresses.`;
    }
    el.ecu.innerHTML = state.ecus
      .map(
        (ecu) =>
          `<option value="${escapeHtml(ecu.href)}">${escapeHtml(ecu.group || "?")} — ${escapeHtml(ecu.ecuname)} (${escapeHtml(ecu.address || "")})</option>`
      )
      .join("");
    const wanted = state.saved.ecu;
    const selected = state.ecus.some((ecu) => ecu.href === wanted) ? wanted : state.ecus[0].href;
    el.ecu.value = selected;
    await onEcuChange();
  } catch (err) {
    log("error", `Cannot load ECUs: ${err.message}`);
    el.ecu.innerHTML = `<option value="">ECU list failed</option>`;
  }
}

async function onEcuChange() {
  const href = el.ecu.value;
  if (!href) return;
  const loadToken = ++state.ecuLoadToken;
  savePrefs({ ecu: href });
  if (state.sessionActive) await stopSession(false, "ECU changed");
  state.meta = null;
  state.layout = null;
  state.screenName = "";
  state.explorerSelected = null;
  state.explorerDetail = null;
  clearScreen();
  updateSessionButtons();
  if (el.explorerDetail) {
    el.explorerDetail.innerHTML = `<div style="color:var(--text-muted);">Select a request to read or write it.</div>`;
  }
  if (el.explorerCount) el.explorerCount.textContent = "0 requests";
  el.category.innerHTML = `<option value="">Loading...</option>`;
  el.screen.innerHTML = "";
  try {
    const loadedMeta = await apiGet(`/api/ddt4all/ecu?href=${encodeURIComponent(href)}`);
    if (loadToken !== state.ecuLoadToken) return;
    state.meta = loadedMeta;
    const meta = state.meta;
    if (el.ecuInfo) {
      const bits = meta.obd.ext ? "29-bit" : "11-bit";
      const lines = [
        `${meta.ecuname} · ${meta.obd.protocol} · ${bits} ${meta.obd.txIdHex || "?"} → ${meta.obd.rxIdHex || "?"}`,
        `Endian: ${meta.endian || "?"} · Requests: ${meta.requestCount} · Data items: ${meta.dataCount} · Layout screens: ${meta.layout.totalScreens}`,
        `Session: ${meta.session?.commandHex || "10C0"}${meta.session?.label ? ` (${meta.session.label})` : ""} · Tester present: ${meta.testerPresentHex || "3E"}`,
      ];
      if (!meta.supported) {
        lines.push("⚠ This ECU has no usable CAN request/response IDs; it cannot be diagnosed by this view.");
      }
      for (const warning of meta.warnings || []) lines.push(`⚠ ${warning}`);
      el.ecuInfo.textContent = lines.join("\n");
    }
    updateSessionButtons();
    updateExplorerContext();
    if (!meta.layout.hasScreens) {
      el.category.innerHTML = `<option value="">No layout screens</option>`;
      el.screen.innerHTML = `<option value="">No layout screens</option>`;
      el.empty.innerHTML =
        "This ECU definition has an <strong>empty DDT4all layout</strong> in <code>ecu.zip</code>.<br />Use the <strong>Request Explorer</strong> below to browse and execute its raw read/write requests.";
      el.empty.style.display = "block";
      el.stage.style.display = "none";
      el.screenTitle.textContent = `${meta.ecuname} · no layout`;
      el.screenStats.textContent = `${meta.requestCount} requests`;
      openExplorer(true);
      return;
    }
    updateSessionButtons();
    populateCategories();
    await onCategoryChange();
    updateExplorerContext();
    if (state.ddtView === "explorer") loadRequestList();
  } catch (err) {
    log("error", `Cannot load ECU definition: ${err.message}`);
    el.category.innerHTML = `<option value="">Error</option>`;
    if (el.ecuInfo) el.ecuInfo.textContent = `ECU load failed: ${err.message}`;
  }
}

function populateCategories() {
  const cats = state.meta?.layout?.categories || [];
  if (!cats.length) {
    el.category.innerHTML = `<option value="">All screens</option>`;
    el.screen.innerHTML = (state.meta?.layout?.screens || [])
      .map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`)
      .join("");
    return;
  }
  el.category.innerHTML = cats
    .map((cat) => `<option value="${escapeHtml(cat.name)}">${escapeHtml(cat.name)}</option>`)
    .join("");
  const wanted = state.saved.category;
  if (wanted && cats.some((cat) => cat.name === wanted)) el.category.value = wanted;
}

async function onCategoryChange() {
  const cats = state.meta?.layout?.categories || [];
  const categoryName = el.category.value;
  if (categoryName) savePrefs({ category: categoryName });
  let names;
  if (cats.length) {
    const cat = cats.find((c) => c.name === categoryName) || cats[0];
    names = cat ? cat.screens : [];
  } else {
    names = (state.meta?.layout?.screens || []).map((s) => s.name);
  }
  el.screen.innerHTML = names.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  if (!names.length) {
    clearScreen();
    return;
  }
  const wanted = state.saved.screen;
  el.screen.value = names.includes(wanted) ? wanted : names[0];
  await loadScreen();
}

function clearScreen() {
  stopPollTimer();
  state.pollGeneration++;
  state.screenLoadId++;
  state.currentScreenData = null;
  state.displayBindings = [];
  state.inputBindings = [];
  state.buttonBindings = [];
  state.screenPxW = 0;
  state.screenPxH = 0;
  if (el.screenRoot) el.screenRoot.innerHTML = "";
  if (el.stage) el.stage.style.display = "none";
  if (el.empty) {
    el.empty.style.display = "block";
    el.empty.innerHTML =
      "Select a car, ECU and layout screen to render the DDT4all view. The view is drawn directly from <code>ecu_def/ecu.zip</code>; displayed values are read over the active OBD/UDS interface.";
  }
  if (el.screenTitle) el.screenTitle.textContent = "Layout View";
  if (el.screenStats) el.screenStats.textContent = "No screen";
}

async function loadScreen() {
  if (!state.meta) return;
  const screenName = el.screen.value;
  if (!screenName) return;
  const loadId = ++state.screenLoadId;
  savePrefs({ screen: screenName });
  stopPollTimer();
  state.pollGeneration++;
  state.screenName = screenName;
  try {
    const data = await apiGet(
      `/api/ddt4all/screen?href=${encodeURIComponent(state.meta.href)}&name=${encodeURIComponent(screenName)}`
    );
    if (loadId !== state.screenLoadId) return;
    state.currentScreenData = data;
    renderScreen(data);
    if (state.sessionActive) {
      if (!state.autoRefresh) await sendPresend(data);
      await pollOnce(true);
      if (state.autoRefresh) schedulePoll();
    }
  } catch (err) {
    log("error", `Cannot load layout screen "${screenName}": ${err.message}`);
    clearScreen();
  }
}

function applyRect(node, rect) {
  if (!rect) return;
  node.style.left = `${Number(rect.left || 0) / LAYOUT_SCALE}px`;
  node.style.top = `${Number(rect.top || 0) / LAYOUT_SCALE}px`;
  node.style.width = `${Math.max(0, Number(rect.width || 0) / LAYOUT_SCALE)}px`;
  node.style.height = `${Math.max(0, Number(rect.height || 0) / LAYOUT_SCALE)}px`;
}

function applyFont(node, font) {
  const css = fontCss(font);
  node.style.fontFamily = css.fontFamily;
  node.style.fontSize = css.fontSize;
  node.style.fontWeight = css.fontWeight;
  node.style.fontStyle = css.fontStyle;
}

function alignmentOf(value) {
  if (String(value) === "2") return "center";
  if (String(value) === "1") return "flex-end";
  return "flex-start";
}

function graphicUrl(name) {
  return `/api/ddt4all/graphic?name=${encodeURIComponent(String(name).replace(/\\/g, "/"))}`;
}

function renderScreen(data) {
  state.displayBindings = [];
  state.inputBindings = [];
  state.buttonBindings = [];
  state.valueCache.clear();

  const screen = data.screen || {};
  const width = Math.max(100, Number(screen.width || 8000) / LAYOUT_SCALE);
  const height = Math.max(100, Number(screen.height || 6000) / LAYOUT_SCALE);
  state.screenPxW = width;
  state.screenPxH = height;

  const root = el.screenRoot;
  root.innerHTML = "";
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;
  root.style.background = cssColor(screen.color, "#ffffff");
  root.style.transform = `scale(${state.scale})`;

  for (const label of screen.labels || []) createLabel(label, root);
  for (const display of screen.displays || []) createDisplay(display, root, data);
  for (const input of screen.inputs || []) createInput(input, root, data);
  for (const button of screen.buttons || []) createButton(button, root, data);

  el.empty.style.display = "none";
  el.stage.style.display = "block";
  el.screenTitle.textContent = `${state.meta?.ecuname || "ECU"} · ${data.name}`;
  el.screenStats.textContent = `${data.stats.labels} labels · ${data.stats.displays} values · ${data.stats.inputs} inputs · ${data.stats.buttons} buttons`;
  el.screenStats.classList.remove("badge-info", "badge-ok", "badge-warn", "badge-err");
  el.screenStats.classList.add("badge-info");
  applyZoom();
}

function createLabel(def, root) {
  const node = document.createElement("div");
  node.className = "ddt-label";
  applyRect(node, def.bbox);
  applyFont(node, def.font);
  node.style.background = cssColor(def.color, "transparent");
  node.style.color = cssColor(def.fontcolor, "#111111");
  node.style.justifyContent = alignmentOf(def.alignment);

  const text = String(def.text ?? "");
  if (text.startsWith("::pic:")) {
    const name = text.slice(6);
    const img = document.createElement("img");
    img.alt = name;
    img.src = graphicUrl(name);
    img.addEventListener("error", () => {
      node.textContent = name;
    });
    node.appendChild(img);
  } else {
    node.textContent = text;
  }
  root.appendChild(node);
}

function createDisplay(def, root, data) {
  const node = document.createElement("div");
  node.className = "ddt-display";
  applyRect(node, def.rect);
  applyFont(node, def.font);
  node.style.background = cssColor(def.color, "transparent");
  node.style.color = cssColor(def.fontcolor, "#111111");

  const nameNode = document.createElement("div");
  nameNode.className = "ddt-display-name";
  nameNode.textContent = String(def.text ?? "");
  nameNode.style.width = `${Math.max(0, Number(def.width || 0) / LAYOUT_SCALE)}px`;
  nameNode.title = nameNode.textContent;

  const valueNode = document.createElement("div");
  valueNode.className = "ddt-display-value ddt-value-pending";
  valueNode.textContent = "—";

  node.appendChild(nameNode);
  node.appendChild(valueNode);
  root.appendChild(node);

  const reqKey = resolveKey(data.requests, def.request);
  const request = reqKey ? data.requests[reqKey] : null;
  const itemKey = request ? resolveKey(request.receivebyte_dataitems, def.text) : null;
  const item = itemKey ? request.receivebyte_dataitems[itemKey] : null;
  const dataKey = resolveKey(data.data, def.text);
  const dataDef = dataKey ? data.data[dataKey] : null;

  if (!request || !item || !dataDef) {
    valueNode.textContent = "N/A";
    valueNode.classList.remove("ddt-value-pending");
    valueNode.classList.add("ddt-value-invalid");
    valueNode.title = `Could not resolve this layout cell (request=${def.request}, data=${def.text})`;
    return;
  }

  const bits = Number(dataDef.bitscount ?? 8);
  const endian = item.endian || state.meta?.endian || "";
  const info = [
    String(def.text),
    dataDef.comment || "",
    `Request: ${request.sentbytes}`,
    `Bits: ${bits} · FirstByte: ${item.firstbyte} · BitOffset: ${item.bitoffset} · Endian: ${endian}`,
    `Unit: ${dataDef.unit || "none"}`,
  ]
    .filter(Boolean)
    .join("\n");
  valueNode.title = info;

  state.displayBindings.push({
    reqName: reqKey,
    dataName: itemKey,
    dataKey,
    label: String(def.text || ""),
    valueNode,
    baseTitle: info,
    status: "pending",
    lastValue: null,
  });
}

function createInput(def, root, data) {
  const node = document.createElement("div");
  node.className = "ddt-input";
  applyRect(node, def.rect);
  applyFont(node, def.font);
  node.style.background = cssColor(def.color, "transparent");
  node.style.color = cssColor(def.fontcolor, "#111111");

  const nameNode = document.createElement("div");
  nameNode.className = "ddt-input-name";
  nameNode.textContent = String(def.text ?? "");
  nameNode.style.width = `${Math.max(0, Number(def.width || 0) / LAYOUT_SCALE)}px`;
  nameNode.title = nameNode.textContent;

  const dataKey = resolveKey(data.data, def.text);
  const dataDef = dataKey ? data.data[dataKey] : null;
  const reqKey = resolveKey(data.requests, def.request);
  const request = reqKey ? data.requests[reqKey] : null;

  let control;
  if (dataDef && dataDef.lists && Object.keys(dataDef.lists).length > 0) {
    control = document.createElement("select");
    control.className = "ddt-input-value";
    const entries = Object.entries(dataDef.lists).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    control.innerHTML = entries
      .map(([raw, label]) => `<option value="${escapeHtml(label)}">${escapeHtml(label)}</option>`)
      .join("");
  } else {
    control = document.createElement("input");
    control.type = "text";
    control.className = "ddt-input-value";
    control.placeholder = dataDef ? "value" : "missing";
    control.disabled = !dataDef;
  }
  if (dataDef?.comment) control.title = dataDef.comment;

  node.appendChild(nameNode);
  node.appendChild(control);
  root.appendChild(node);

  if (!dataDef || !request) {
    control.disabled = true;
    control.title = `Could not resolve input (request=${def.request}, data=${def.text})`;
    return;
  }

  const binding = {
    reqName: reqKey,
    dataName: dataKey,
    control,
    dataDef,
    touched: false,
  };
  const markTouched = () => {
    binding.touched = true;
  };
  control.addEventListener("input", markTouched);
  control.addEventListener("change", markTouched);
  state.inputBindings.push(binding);
}

function createButton(def, root, data) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "ddt-btn";
  applyRect(node, def.rect);
  applyFont(node, def.font);

  const text = String(def.text ?? "");
  if (text.toUpperCase().startsWith("::BTN:")) {
    const name = text
      .replace(/::BTN:\|/i, "")
      .replace(/::btn:\|/i, "")
      .replace(/::btn:(DOWN|UP|LEFT|RIGHT)\|/i, "")
      .replace(/\\/g, "/");
    const img = document.createElement("img");
    img.alt = name;
    img.src = graphicUrl(name);
    img.addEventListener("error", () => {
      node.classList.remove("ddt-btn-image");
      node.innerHTML = "";
      node.textContent = name;
    });
    node.classList.add("ddt-btn-image");
    node.appendChild(img);
  } else {
    node.textContent = text;
  }

  const sends = Array.isArray(def.send) ? def.send : [];
  node.title = sends.length
    ? sends.map((s) => `${s.RequestName}${Number(s.Delay) ? ` (+${s.Delay} ms)` : ""}`).join("\n")
    : text;
  root.appendChild(node);

  const binding = { def, node, sends, running: false };
  node.addEventListener("click", () => onButtonClick(binding, data));
  state.buttonBindings.push(binding);
}

function applyZoom() {
  if (!state.screenPxW || !state.screenPxH || !el.stage) return;
  const available = Math.max(320, (el.layoutWrap.clientWidth || 900) - 24);
  let scale;
  if (state.zoomMode === "fit") {
    scale = Math.max(0.12, Math.min(available / state.screenPxW, 1.5));
  } else {
    scale = Math.max(0.1, Number(state.zoomMode) || 1);
  }
  state.scale = scale;
  el.screenRoot.style.transform = `scale(${scale})`;
  el.stage.style.width = `${state.screenPxW * scale}px`;
  el.stage.style.height = `${state.screenPxH * scale}px`;
}

function stopPollTimer() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function schedulePoll() {
  stopPollTimer();
  if (!state.sessionActive || !state.autoRefresh || !state.currentScreenData) return;
  state.pollTimer = setTimeout(async () => {
    await pollOnce();
    schedulePoll();
  }, state.refreshMs);
}

function displayedRequestNames() {
  const names = new Set();
  for (const binding of state.displayBindings) {
    if (binding.reqName) names.add(binding.reqName);
  }
  const screen = state.currentScreenData;
  const result = [];
  for (const name of names) {
    const request = screen?.requests?.[name];
    if (!request) continue;
    if (request.manualsend) continue;
    result.push(name);
  }
  return result;
}

async function pollOnce(manual = false) {
  if (state.inFlight || state.writeInFlight) return;
  if (!state.sessionActive || !state.currentScreenData) {
    if (manual) log("warn", "Start a diagnostic session before reading values.");
    return;
  }
  const requests = displayedRequestNames();
  if (!requests.length) {
    if (manual) log("info", "This screen has no readable display requests.");
    return;
  }

  state.inFlight = true;
  const generation = ++state.pollGeneration;
  const started = performance.now();
  try {
    const data = await apiPost("/api/ddt4all/read", {
      href: state.meta.href,
      requests,
      protocol: state.protocol,
    });
    if (generation !== state.pollGeneration) return;
    applyResults(data.results || []);
    logLayoutValuesMarker();
    state.lastPollAt = Date.now();
    state.consecutiveErrors = 0;
    if (state.sessionActive) {
      setBadge(state.protocol === "canfd" ? "Session · CAN-FD" : "Session · CAN", "ok");
    }
    const elapsed = Math.round(performance.now() - started);
    el.screenStats.title = `Last update ${new Date().toLocaleTimeString()} · ${requests.length} request(s) · ${elapsed} ms`;
    if (manual) log("ok", `Read ${requests.length} request(s) in ${elapsed} ms.`);
  } catch (err) {
    if (generation !== state.pollGeneration) return;
    state.consecutiveErrors++;
    log("error", `Read failed: ${err.message}`);
    for (const binding of state.displayBindings) {
      if (!binding.reqName) continue;
      binding.valueNode.textContent = "ERR";
      binding.valueNode.classList.remove("ddt-value-pending", "ddt-value-ok");
      binding.valueNode.classList.add("ddt-value-invalid");
      binding.valueNode.title = err.message;
    }
    if (state.consecutiveErrors === 1 || state.consecutiveErrors % 5 === 0) {
      setBadge("Read error", "warn");
    }
  } finally {
    state.inFlight = false;
  }
}

function logLayoutValuesMarker() {
  if (!state.logLayoutValues || state.displayBindings.length === 0) return;
  const values = state.displayBindings.map((binding) => ({
    name: String(binding.label || binding.dataName || binding.dataKey || "value").replace(/\s+/g, " ").trim(),
    dataName: binding.dataName || null,
    request: binding.reqName || null,
    status: binding.status || "pending",
    value: binding.lastValue ? binding.lastValue.value : String(binding.valueNode?.textContent || ""),
    unit: binding.lastValue?.unit || "",
    rawHex: binding.lastValue?.rawHex ?? null,
    matchedList: binding.lastValue?.matchedList ?? null,
  }));
  const payload = {
    schema: "xcb.ddt4all.layout-values",
    version: 1,
    source: "xcb-can-studio",
    ecu: {
      name: state.meta?.ecuname || null,
      txId: state.meta?.obd?.txIdHex || null,
      rxId: state.meta?.obd?.rxIdHex || null,
      protocol: state.protocol,
    },
    screen: state.screenName || null,
    values,
  };
  const label = `DDT4ALL_JSON ${JSON.stringify(payload)}`;

  // Keep marker order identical to the refresh order even when polls overlap.
  const previous = state.layoutMarkerQueue || Promise.resolve();
  state.layoutMarkerQueue = previous
    .then(async () => {
      const result = await apiPost("/api/record/marker", { label });
      if (result?.marker?.recordedToFile) {
        state.layoutMarkerInactiveWarned = false;
      } else if (!state.layoutMarkerInactiveWarned) {
        state.layoutMarkerInactiveWarned = true;
        log("warn", "Layout value markers are enabled, but no recording is active; start a recording to store them in the candump/ASC file.");
      }
    })
    .catch((err) => {
      if (!state.layoutMarkerInactiveWarned) {
        state.layoutMarkerInactiveWarned = true;
        log("warn", `Could not write layout value marker: ${err.message}`);
      }
    });
}

function applyResults(results) {
  const byRequest = new Map(results.map((result) => [result.request, result]));
  for (const binding of state.displayBindings) {
    if (!binding.reqName) continue;
    const result = byRequest.get(binding.reqName);
    if (!result) continue;
    const valueNode = binding.valueNode;
    if (!result.ok) {
      valueNode.textContent = "ERR";
      valueNode.classList.remove("ddt-value-pending", "ddt-value-ok");
      valueNode.classList.add("ddt-value-invalid");
      valueNode.title = `${binding.baseTitle}\n\nError: ${result.error || "request failed"}${result.nrcName ? ` (${result.nrcName})` : ""}`;
      binding.status = "error";
      binding.lastValue = null;
      continue;
    }
    const value = result.values?.[binding.dataName];
    if (!value) {
      valueNode.textContent = "N/A";
      valueNode.classList.remove("ddt-value-pending", "ddt-value-ok");
      valueNode.classList.add("ddt-value-invalid");
      valueNode.title = `${binding.baseTitle}\n\nNo decoded value for "${binding.dataName}".`;
      binding.status = "missing";
      binding.lastValue = null;
      continue;
    }
    if (value.invalid) {
      valueNode.textContent = "N/A";
      valueNode.classList.remove("ddt-value-pending", "ddt-value-ok");
      valueNode.classList.add("ddt-value-invalid");
      valueNode.title = `${binding.baseTitle}\n\n${value.error || "invalid value"}`;
      binding.status = "invalid";
      binding.lastValue = null;
      continue;
    }
    const shown = `${value.display}${value.unit ? ` ${value.unit}` : ""}`;
    valueNode.textContent = shown;
    valueNode.classList.remove("ddt-value-pending", "ddt-value-invalid");
    valueNode.classList.add("ddt-value-ok");
    valueNode.title = `${binding.baseTitle}\nRaw: ${value.rawHex}${value.matchedList ? `\nList: ${value.matchedList}` : ""}`;
    binding.status = "ok";
    binding.lastValue = {
      value: String(value.display ?? ""),
      unit: String(value.unit || ""),
      rawHex: value.rawHex == null ? null : String(value.rawHex),
      matchedList: value.matchedList == null ? null : String(value.matchedList),
    };
    state.valueCache.set(binding.dataName, value.display);
    if (binding.dataKey) state.valueCache.set(binding.dataKey, value.display);
  }

  for (const binding of state.inputBindings) {
    if (binding.touched) continue;
    if (!state.valueCache.has(binding.dataName)) continue;
    const value = state.valueCache.get(binding.dataName);
    if (binding.control.tagName === "SELECT") {
      const options = Array.from(binding.control.options);
      const match = options.find((option) => option.value === value || option.textContent === value);
      if (match) binding.control.value = match.value;
    } else {
      binding.control.value = value;
    }
  }
}

function collectInputValues(reqName) {
  const values = {};
  for (const binding of state.inputBindings) {
    if (binding.reqName !== reqName) continue;
    const value = binding.control.tagName === "SELECT" ? binding.control.value : binding.control.value.trim();
    if (value === "") continue;
    values[binding.dataName] = value;
  }
  return values;
}

function requestSid(request) {
  const text = String(request?.sentbytes || "");
  if (text.length < 2) return null;
  return parseInt(text.slice(0, 2), 16);
}

function needsConfirmation(requests) {
  const unsafe = [];
  for (const request of requests) {
    if (!request) continue;
    const sid = requestSid(request);
    if (sid === null) continue;
    if (!SAFE_SIDS.has(sid)) unsafe.push(`${request.name} [${request.sentbytes}]`);
  }
  return unsafe;
}

async function onButtonClick(binding, screenData) {
  if (state.writeInFlight) return;
  for (const message of binding.def.messages || []) {
    if (message) window.alert(message);
  }
  if (!binding.sends.length) {
    log("warn", `Button "${binding.def.text}" has no request attached.`);
    return;
  }

  const executeList = [];
  const requestDefs = [];
  for (const send of binding.sends) {
    const reqKey = resolveKey(screenData.requests, send.RequestName);
    if (!reqKey) {
      log("error", `Button request not found: ${send.RequestName}`);
      continue;
    }
    const request = screenData.requests[reqKey];
    requestDefs.push(request);
    executeList.push({
      name: reqKey,
      values: collectInputValues(reqKey),
      delayMs: Math.max(0, Number(send.Delay) || 0),
    });
  }
  if (!executeList.length) return;

  const unsafe = needsConfirmation(requestDefs);
  if (unsafe.length) {
    const ok = window.confirm(
      `This button will send non-read-only request(s):\n\n${unsafe.join("\n")}\n\nOnly continue if you understand the effect on the vehicle.`
    );
    if (!ok) return;
  }

  if (!state.sessionActive) {
    log("warn", "Start a diagnostic session before sending requests.");
    return;
  }

  state.writeInFlight = true;
  state.pollGeneration++;
  binding.running = true;
  binding.node.classList.add("ddt-btn-running");
  stopPollTimer();
  try {
    const data = await apiPost("/api/ddt4all/execute", {
      href: state.meta.href,
      requests: executeList,
      protocol: state.protocol,
    });
    for (const result of data.results || []) {
      if (result.ok) {
        log(
          "ok",
          `${result.request}: sent ${result.sentHex}${result.noResponse ? " (no response expected)" : ` → ${result.pduHex}`}`
        );
      } else {
        log(
          "error",
          `${result.request}: ${result.error}${result.nrcName ? ` (${result.nrcName})` : ""}`
        );
      }
    }
    applyResults(data.results || []);
  } catch (err) {
    log("error", `Button request failed: ${err.message}`);
  } finally {
    state.writeInFlight = false;
    binding.running = false;
    binding.node.classList.remove("ddt-btn-running");
    await pollOnce(true);
    if (state.autoRefresh) schedulePoll();
  }
}

async function sendPresend(screenData) {
  if (state.autoRefresh) return;
  const list = (screenData.screen.presend || [])
    .map((item) => ({
      name: item.RequestName,
      values: collectInputValues(item.RequestName),
      delayMs: Math.max(0, Number(item.Delay) || 0),
    }))
    .filter((item) => item.name);
  if (!list.length) return;
  try {
    const data = await apiPost("/api/ddt4all/execute", {
      href: state.meta.href,
      requests: list,
      protocol: state.protocol,
    });
    for (const result of data.results || []) {
      log(result.ok ? "debug" : "error", `Presend ${result.request}: ${result.ok ? "ok" : result.error}`);
    }
  } catch (err) {
    log("warn", `Presend failed: ${err.message}`);
  }
}

async function startSession() {
  if (!state.meta) {
    log("warn", "Select an ECU first.");
    return;
  }
  if (state.meta.supported === false) {
    log("error", "This ECU cannot be diagnosed over CAN (unsupported protocol or missing request/response IDs).");
    return;
  }
  if (!state.currentScreenData && state.meta.layout.hasScreens) {
    log("warn", "Select a layout screen first.");
    return;
  }
  await refreshAdapterStatus(false);
  if (!state.adapter?.connected) {
    log("error", "No CAN adapter connected. Open Adapter Setup & Live first.");
    setBadge("Adapter offline", "err");
    return;
  }
  if (!state.adapter?.streaming) {
    log("error", "The CAN bus is stopped. Start streaming in Adapter Setup & Live first.");
    setBadge("Bus stopped", "warn");
    return;
  }
  if (state.protocol === "canfd" && state.adapter.fdEnabled === false) {
    log(
      "error",
      "CAN-FD is selected but the adapter is not streaming with a CAN-FD data bitrate. Restart the adapter with CAN-FD enabled, or select Classic CAN."
    );
    return;
  }

  const targetHref = state.meta.href;
  const startToken = ++state.sessionStartToken;
  el.start.disabled = true;
  setBadge("Starting session...", "info");
  try {
    const data = await apiPost("/api/ddt4all/session", {
      action: "start",
      href: targetHref,
      protocol: state.protocol,
    });
    if (startToken !== state.sessionStartToken || state.meta?.href !== targetHref) {
      apiPost("/api/ddt4all/session", { action: "stop" }).catch(() => {});
      log("warn", "Session start was cancelled because the ECU or session state changed.");
      setBadge("Ready", "info");
      updateSessionButtons();
      return;
    }
    state.sessionActive = true;
    state.lastSessionStartAt = Date.now();
    window.dispatchEvent(new CustomEvent("xcb:ddt4all-session", {
      detail: {
        active: true,
        href: targetHref,
        ecu: state.meta?.ecuname || null,
        protocol: state.protocol,
      },
    }));
    state.sessionInfo = data.session;
    const result = data.sessionResult || {};
    log(
      result.ok ? "ok" : "warn",
      `Session ${data.session?.sessionCommandHex || "?"} via ${data.session?.txIdHex} → ${data.session?.rxIdHex} (${state.protocol.toUpperCase()})`
    );
    if (result.ok && result.pduHex) log("debug", `Session response ${result.pduHex}`);
    if (data.warning) log("warn", data.warning);
    setBadge(state.protocol === "canfd" ? "Session · CAN-FD" : "Session · CAN", "ok");
    updateSessionButtons();
    if (state.currentScreenData) {
      if (!state.autoRefresh) await sendPresend(state.currentScreenData);
      await pollOnce(true);
      if (state.autoRefresh) schedulePoll();
    }
  } catch (err) {
    state.sessionActive = false;
    state.sessionInfo = null;
    log("error", `Session start failed: ${err.message}`);
    setBadge("Session failed", "err");
    updateSessionButtons();
  }
}

async function stopSession(showLog = true, reason = "") {
  if (state.backuping) state.backupCancel = true;
  const wasActive = state.sessionActive;
  state.sessionStartToken++;
  state.sessionActive = false;
  state.sessionInfo = null;
  window.dispatchEvent(new CustomEvent("xcb:ddt4all-session", {
    detail: { active: false, protocol: state.protocol },
  }));
  stopPollTimer();
  state.pollGeneration++;
  updateSessionButtons();
  if (wasActive) {
    try {
      await apiPost("/api/ddt4all/session", { action: "stop" });
    } catch {}
    if (showLog) log("info", `Diagnostic session stopped${reason ? ` (${reason})` : ""}.`);
  }
  if (state.adapter?.connected && state.adapter?.streaming) {
    setBadge(state.protocol === "canfd" ? "Ready · CAN-FD" : "Ready · CAN", "info");
  } else if (state.adapter?.connected) {
    setBadge("Bus stopped", "warn");
  } else {
    setBadge("Adapter offline", "err");
  }
}


function setBackupStatus(text, kind = "info") {
  if (!el.backupStatus) return;
  if (!text) {
    el.backupStatus.style.display = "none";
    el.backupStatus.textContent = "";
    return;
  }
  el.backupStatus.style.display = "inline-block";
  el.backupStatus.className = `badge badge-${kind}`;
  el.backupStatus.textContent = text;
}

function downloadBackupFallback(fileName, content) {
  try {
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  } catch {}
}

async function backupEcu() {
  if (state.backuping) {
    state.backupCancel = true;
    if (el.backup) el.backup.textContent = "Cancelling...";
    log("info", "Cancelling ECU backup after the current batch...");
    return;
  }
  if (!state.sessionActive || !state.meta) {
    log("warn", "Start an ECU diagnostic session before making a backup.");
    return;
  }

  let plan;
  try {
    plan = await apiGet(`/api/ddt4all/backup-plan?href=${encodeURIComponent(state.meta.href)}`);
  } catch (err) {
    log("error", `Could not build ECU backup plan: ${err.message}`);
    return;
  }
  const requests = Array.isArray(plan.requests) ? plan.requests : [];
  if (!requests.length) {
    log("warn", "No read-only requests are available for this ECU definition.");
    return;
  }
  const confirmed = window.confirm(
    `Read ${requests.length.toLocaleString()} unique read-only requests from ${plan.ecuname || state.meta.ecuname}?\n\n` +
      "This is the same read-only request dump Pyren uses for an ECU backup. " +
      "Requests are sent serially and may take several minutes. Use Cancel Backup to stop early."
  );
  if (!confirmed) return;

  state.backuping = true;
  state.backupCancel = false;
  if (el.backupLinks) el.backupLinks.innerHTML = "";
  setBackupStatus(`Backup 0/${requests.length}`, "info");
  updateSessionButtons();
  log("info", `Starting ECU backup of ${plan.ecuname || state.meta.ecuname}: ${requests.length} unique read-only request(s).`);

  const startedAt = new Date();
  const collected = [];
  let okCount = 0;
  let failedCount = 0;
  let noResponseCount = 0;
  let aborted = false;
  const batchSize = 4;
  const batchTimeoutMs = 250;

  for (let index = 0; index < requests.length; index += batchSize) {
    if (state.backupCancel) {
      aborted = true;
      break;
    }
    const batch = requests.slice(index, index + batchSize);
    let data;
    try {
      data = await apiPost("/api/ddt4all/read", {
        href: plan.href || state.meta.href,
        protocol: state.protocol,
        requests: batch.map((request) => request.name),
        timeoutMs: batchTimeoutMs,
      });
    } catch (err) {
      aborted = true;
      log("error", `ECU backup stopped: ${err.message}`);
      for (const request of batch) {
        failedCount++;
        collected.push({
          name: request.name,
          aliases: request.aliases || [request.name],
          sentHex: request.sentbytes,
          ok: false,
          error: err.message,
        });
      }
      break;
    }
    const resultsByName = new Map((data.results || []).map((result) => [result.request, result]));
    for (const request of batch) {
      const result = resultsByName.get(request.name) || { ok: false, error: "No result for request" };
      const sentHex = String(result.sentHex || request.sentbytes || "").toUpperCase();
      const responseHex = String(result.pduHex || result.rawPduHex || "").toUpperCase();
      if (result.ok) okCount++;
      else failedCount++;
      if (result.noResponse) noResponseCount++;
      collected.push({
        name: request.name,
        aliases: request.aliases || [request.name],
        sentHex,
        responseHex,
        ok: Boolean(result.ok),
        noResponse: Boolean(result.noResponse),
        elapsedMs: result.elapsedMs ?? null,
        error: result.error || null,
        errorName: result.errorName || null,
        nrc: result.nrc ?? null,
        nrcName: result.nrcName || null,
        values: result.values || null,
      });
    }
    const done = Math.min(requests.length, index + batch.length);
    setBackupStatus(`Backup ${done}/${requests.length} · ${okCount} ok · ${failedCount} failed`, "info");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const completed = !aborted && collected.length === requests.length;
  if (el.backupStatus) {
    el.backupStatus.textContent = `Backup ${collected.length}/${requests.length} · ${okCount} ok · ${failedCount} failed`;
  }

  const stamp = startedAt.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
  const safeEcu = String(plan.ecuname || state.meta.ecuname || "ecu").replace(/[^a-zA-Z0-9._-]/g, "_");
  const baseName = `${stamp}_${safeEcu}`;
  const backup = {
    schema: "xcb.ecu-backup",
    version: 1,
    createdAt: startedAt.toISOString(),
    completed,
    aborted,
    project: el.car?.value || "",
    href: plan.href || state.meta.href,
    ecuname: plan.ecuname || state.meta.ecuname,
    protocol: state.protocol,
    txIdHex: state.meta.obd?.txIdHex || state.sessionInfo?.txIdHex || null,
    rxIdHex: state.meta.obd?.rxIdHex || state.sessionInfo?.rxIdHex || null,
    session: state.sessionInfo || null,
    plan: {
      totalDefinitionRequests: plan.totalRequests ?? null,
      uniqueReadRequests: requests.length,
    },
    progress: {
      processed: collected.length,
      ok: okCount,
      failed: failedCount,
      noResponse: noResponseCount,
    },
    requests: collected,
  };
  const pyrenDump = collected
    .filter((request) => request.responseHex)
    .map((request) => `${request.sentHex || ""}:${request.responseHex}`)
    .join("\n") + (collected.some((request) => request.responseHex) ? "\n" : "");
  const jsonText = JSON.stringify(backup, null, 2);

  let saved = null;
  try {
    saved = await apiPost("/api/ddt4all/backup-save", {
      baseName,
      json: jsonText,
      pyren: pyrenDump,
    });
  } catch (err) {
    log("warn", `Could not save ECU backup to the workspace (${err.message}); downloading instead.`);
    downloadBackupFallback(`${baseName}.json`, jsonText);
  }

  if (saved?.files?.length) {
    const names = saved.files.map((file) => file.name).join(", ");
    log(
      "ok",
      `ECU backup ${completed ? "complete" : "saved (partial)"}: ${okCount} ok, ${failedCount} failed, ${collected.length}/${requests.length} processed. Saved ${names} in the workspace ecu-backups folder.`
    );
    if (el.backupLinks) {
      el.backupLinks.innerHTML = saved.files
        .map((file) => {
          const label = file.kind === "json" ? "Download JSON" : "Download Pyren TXT";
          return `<a class="btn btn-sm" href="${escapeHtml(file.url)}" download title="${escapeHtml(file.name)}">${label}</a>`;
        })
        .join("");
    }
    setBackupStatus(`Backup saved · ${okCount} ok · ${failedCount} failed`, failedCount ? "warn" : "ok");
  } else if (!saved) {
    setBackupStatus(`Backup downloaded · ${okCount} ok · ${failedCount} failed`, failedCount ? "warn" : "ok");
  }

  state.backuping = false;
  state.backupCancel = false;
  updateSessionButtons();
}

function updateExplorerContext() {
  if (!el.explorerContext) return;
  if (!state.meta) {
    el.explorerContext.textContent = "Select an ECU in Connection & ECU Scan.";
    return;
  }
  const meta = state.meta;
  el.explorerContext.textContent = `${meta.ecuname} · ${meta.obd.txIdHex || "?"} → ${meta.obd.rxIdHex || "?"} · ${meta.requestCount} request(s) · ${meta.layout.totalScreens} layout screen(s)`;
}

function switchDdtView(view) {
  const target = ["connection", "layout", "explorer"].includes(view) ? view : "connection";
  state.ddtView = target;
  savePrefs({ ddtView: target });
  document.querySelectorAll(".ddt-view-btn").forEach((button) => {
    button.classList.toggle("active", button.dataset.ddtview === target);
  });
  document.querySelectorAll(".ddt-subview").forEach((pane) => {
    pane.classList.toggle("active", pane.id === `ddtview-${target}`);
  });

  if (target === "layout") {
    requestAnimationFrame(() => {
      if (state.zoomMode === "fit") applyZoom();
      setTimeout(() => {
        if (state.zoomMode === "fit") applyZoom();
      }, 80);
    });
  } else if (target === "explorer") {
    updateExplorerContext();
    if (state.meta) loadRequestList();
  } else if (target === "connection") {
    refreshAdapterStatus(false);
  }
}

function openExplorer(open) {
  if (open) {
    switchDdtView("explorer");
    updateExplorerContext();
    if (state.meta) loadRequestList();
  } else {
    switchDdtView("layout");
  }
}

async function loadRequestList() {
  if (!state.meta) {
    updateExplorerContext();
    if (el.explorerBody) el.explorerBody.innerHTML = `<tr><td colspan="3" style="color:var(--text-muted);">Select an ECU in Connection & ECU Scan.</td></tr>`;
    if (el.explorerCount) el.explorerCount.textContent = "0 requests";
    return;
  }
  updateExplorerContext();
  try {
    const search = el.explorerSearch.value.trim();
    const data = await apiGet(
      `/api/ddt4all/requests?href=${encodeURIComponent(state.meta.href)}&search=${encodeURIComponent(search)}&limit=250`
    );
    state.explorerRows = data.requests || [];
    el.explorerCount.textContent = `${data.total} request(s)${search ? " matching" : ""}`;
    if (!state.explorerRows.length) {
      el.explorerBody.innerHTML = `<tr><td colspan="3" style="color:var(--text-muted);">No matching requests.</td></tr>`;
      return;
    }
    el.explorerBody.innerHTML = state.explorerRows
      .map((request) => {
        const pills = [
          request.hasRead ? `<span class="ddt-pill read">Read</span>` : "",
          request.hasWrite ? `<span class="ddt-pill write">Write</span>` : "",
          request.manualsend ? `<span class="ddt-pill manual">Manual</span>` : "",
        ].join("");
        return `<tr data-req="${escapeHtml(request.name)}" class="${state.explorerSelected === request.name ? "selected" : ""}">
          <td>${escapeHtml(request.name)}</td>
          <td>${escapeHtml(request.sentbytes)}</td>
          <td>${pills || "—"}</td>
        </tr>`;
      })
      .join("");
    el.explorerBody.querySelectorAll("tr[data-req]").forEach((row) => {
      row.addEventListener("click", () => loadRequestDetail(row.dataset.req));
    });
  } catch (err) {
    log("error", `Request list failed: ${err.message}`);
    el.explorerBody.innerHTML = `<tr><td colspan="3" style="color:var(--red);">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadRequestDetail(name) {
  if (!state.meta) return;
  state.explorerSelected = name;
  el.explorerBody.querySelectorAll("tr[data-req]").forEach((row) => {
    row.classList.toggle("selected", row.dataset.req === name);
  });
  try {
    const data = await apiGet(
      `/api/ddt4all/request?href=${encodeURIComponent(state.meta.href)}&name=${encodeURIComponent(name)}`
    );
    state.explorerDetail = data;
    renderRequestDetail(data);
  } catch (err) {
    el.explorerDetail.innerHTML = `<div style="color:var(--red);">${escapeHtml(err.message)}</div>`;
  }
}

function controlForData(dataDef) {
  if (dataDef?.lists && Object.keys(dataDef.lists).length > 0) {
    const select = document.createElement("select");
    select.className = "ddt-input-value";
    const entries = Object.entries(dataDef.lists).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    select.innerHTML = entries
      .map(([raw, label]) => `<option value="${escapeHtml(label)}">${escapeHtml(label)}</option>`)
      .join("");
    return select;
  }
  const input = document.createElement("input");
  input.type = "text";
  input.className = "ddt-input-value";
  input.placeholder = "value";
  return input;
}

function renderRequestDetail(data) {
  const request = data.request;
  const rows = [];
  for (const input of data.inputs || []) {
    rows.push(`<div class="ddt-detail-row"><label title="${escapeHtml(input.name)}">${escapeHtml(input.name)}</label><span data-input-slot="${escapeHtml(input.name)}"></span></div>`);
  }
  const receive = (data.receive || [])
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.data?.unit || "")}</td><td>${item.data?.bitscount ?? 8} bit</td></tr>`
    )
    .join("");

  el.explorerDetail.innerHTML = `
    <div class="ddt-detail-title">${escapeHtml(request.name)}</div>
    <div class="ddt-detail-sub">Sent: ${escapeHtml(request.sentbytes)}${request.manualsend ? " · manual send" : ""}</div>
    ${rows.length ? `<div class="ddt-detail-title" style="font-size:11px;margin-top:8px;">Write Inputs</div>${rows.join("")}` : `<div style="font-size:11px;color:var(--text-muted);">No write inputs.</div>`}
    <div class="ddt-detail-actions">
      <button id="ddtExplorerSend" class="btn btn-green btn-sm">${request.receivebyte_dataitems && Object.keys(request.receivebyte_dataitems).length ? "Send / Read" : "Send Request"}</button>
      <span style="font-size:10px;color:var(--text-muted);">${request.manualsend ? "Manual-send request" : ""}</span>
    </div>
    ${receive ? `<div class="ddt-detail-title" style="font-size:11px;">Decoded Values</div><table class="ddt-response-table"><thead><tr><th>Data</th><th>Unit</th><th>Size</th></tr></thead><tbody>${receive}</tbody></table>` : ""}
    <div id="ddtExplorerResponse" class="ddt-response"></div>
  `;

  const inputSlots = el.explorerDetail.querySelectorAll("[data-input-slot]");
  (data.inputs || []).forEach((input, index) => {
    const slot = inputSlots[index];
    if (!slot) return;
    const control = controlForData(input.data);
    control.dataset.inputName = input.name;
    slot.appendChild(control);
  });

  const sendButton = document.getElementById("ddtExplorerSend");
  if (sendButton) sendButton.addEventListener("click", () => sendExplorerRequest());
}

async function sendExplorerRequest() {
  if (!state.meta || !state.explorerDetail) return;
  if (state.writeInFlight) return;
  if (!state.sessionActive) {
    log("warn", "Start a diagnostic session before sending requests.");
    return;
  }
  const request = state.explorerDetail.request;
  const href = state.explorerDetail.href;
  const values = {};
  el.explorerDetail.querySelectorAll("[data-input-name]").forEach((control) => {
    const value = control.tagName === "SELECT" ? control.value : control.value.trim();
    if (value !== "") values[control.dataset.inputName] = value;
  });

  const unsafe = needsConfirmation([request]);
  if (unsafe.length) {
    const ok = window.confirm(
      `This will send a non-read-only request:\n\n${unsafe.join("\n")}\n\nOnly continue if you understand the effect on the vehicle.`
    );
    if (!ok) return;
  }

  state.writeInFlight = true;
  state.pollGeneration++;
  const button = document.getElementById("ddtExplorerSend");
  if (button) {
    button.disabled = true;
    button.textContent = "Sending...";
  }
  try {
    const data = await apiPost("/api/ddt4all/execute", {
      href,
      requests: [{ name: request.name, values }],
      protocol: state.protocol,
    });
    const result = data.results?.[0];
    renderExplorerResponse(result);
    log(
      result?.ok ? "ok" : "error",
      result?.ok
        ? `${request.name}: ${result.sentHex}${result.noResponse ? " (no response)" : ` → ${result.pduHex}`}`
        : `${request.name}: ${result?.error || "failed"}`
    );
    if (result?.ok) {
      applyResults([result]);
      // Let pollOnce run before the finally block clears writeInFlight.
      state.writeInFlight = false;
      await pollOnce(true);
      if (state.autoRefresh) schedulePoll();
    }
  } catch (err) {
    renderExplorerResponse({ ok: false, error: err.message });
    log("error", `${request.name}: ${err.message}`);
  } finally {
    state.writeInFlight = false;
    if (button) {
      button.disabled = false;
      button.textContent = "Send / Read";
    }
  }
}

function renderExplorerResponse(result) {
  const target = document.getElementById("ddtExplorerResponse");
  if (!target) return;
  if (!result) {
    target.innerHTML = `<div style="color:var(--text-muted);">No response.</div>`;
    return;
  }
  if (!result.ok) {
    target.innerHTML = `<div style="color:var(--red);">${escapeHtml(result.error || "Request failed")}${result.nrcName ? ` (${escapeHtml(result.nrcName)})` : ""}</div>`;
    return;
  }
  const values = result.values || {};
  const rows = Object.entries(values)
    .map(([name, value]) => {
      const display = value.invalid ? "N/A" : `${value.display}${value.unit ? ` ${value.unit}` : ""}`;
      return `<tr>
        <td>${escapeHtml(name)}</td>
        <td class="${value.invalid ? "ddt-bad" : "ddt-good"}">${escapeHtml(display)}</td>
        <td>${escapeHtml(value.rawHex || "")}</td>
      </tr>`;
    })
    .join("");
  target.innerHTML = `
    <div class="ddt-detail-sub" style="margin-bottom:4px;">Sent: ${escapeHtml(result.sentHex || "")}</div>
    <div class="ddt-detail-sub" style="margin-bottom:8px;">${result.noResponse ? "No response expected (suppressed positive response)." : `Response: ${escapeHtml(result.pduHex || "")}`}</div>
    ${
      rows
        ? `<table class="ddt-response-table"><thead><tr><th>Data</th><th>Decoded</th><th>Raw</th></tr></thead><tbody>${rows}</tbody></table>`
        : `<div style="color:var(--text-muted);">No decoded data items in this response.</div>`
    }
  `;
}

function stepZoom(direction) {
  const presets = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const current = state.scale || 1;
  let target;
  if (direction > 0) target = presets.find((value) => value > current + 0.001) ?? presets[presets.length - 1];
  else target = [...presets].reverse().find((value) => value < current - 0.001) ?? presets[0];
  state.zoomMode = String(target);
  savePrefs({ zoom: state.zoomMode });
  if (el.zoom) el.zoom.value = String(target);
  applyZoom();
}

function bindEvents() {
  el.car?.addEventListener("change", () => onCarChange());
  el.ecu?.addEventListener("change", () => onEcuChange());
  el.category?.addEventListener("change", () => onCategoryChange());
  el.screen?.addEventListener("change", () => loadScreen());
  el.protocol?.addEventListener("change", async () => {
    state.protocol = el.protocol.value === "canfd" ? "canfd" : "can";
    savePrefs({ protocol: state.protocol });
    cancelScan(false);
    clearScanResults("Protocol changed. Click Scan ECUs to rescan.");
    await refreshAdapterStatus(false);
    if (state.sessionActive) {
      log("info", `Protocol changed to ${state.protocol.toUpperCase()}; restarting session.`);
      await stopSession(false, "protocol changed");
      await startSession();
    }
  });
  el.autoRefresh?.addEventListener("change", () => {
    state.autoRefresh = el.autoRefresh.checked;
    savePrefs({ autoRefresh: state.autoRefresh });
    if (state.autoRefresh) {
      if (state.sessionActive) {
        pollOnce().then(() => schedulePoll());
      }
    } else {
      stopPollTimer();
    }
  });
  el.refreshMs?.addEventListener("change", () => {
    state.refreshMs = Number(el.refreshMs.value) || 250;
    savePrefs({ refreshMs: state.refreshMs });
    if (state.sessionActive && state.autoRefresh) schedulePoll();
  });
  el.start?.addEventListener("click", () => startSession());
  el.stop?.addEventListener("click", () => stopSession(true));
  el.backup?.addEventListener("click", () => backupEcu());
  el.scan?.addEventListener("click", () => startScan());
  el.scanStop?.addEventListener("click", () => cancelScan(true));
  el.scanTimeout?.addEventListener("change", () => {
    state.scanTimeout = Number(el.scanTimeout.value) || 150;
    savePrefs({ scanTimeout: state.scanTimeout });
  });
  el.scanIdentify?.addEventListener("change", () => {
    state.scanIdentify = Boolean(el.scanIdentify.checked);
    savePrefs({ scanIdentify: state.scanIdentify });
  });
  el.logLayoutValues?.addEventListener("change", () => {
    state.logLayoutValues = Boolean(el.logLayoutValues.checked);
    if (state.logLayoutValues) {
      state.layoutMarkerInactiveWarned = false;
      log("info", "Layout values will be written as markers after each successful refresh.");
    }
  });
  el.refreshNow?.addEventListener("click", () => pollOnce(true));
  el.refreshStatus?.addEventListener("click", () => refreshAdapterStatus(true));
  el.zoom?.addEventListener("change", () => {
    state.zoomMode = el.zoom.value;
    savePrefs({ zoom: state.zoomMode });
    applyZoom();
  });
  el.zoomIn?.addEventListener("click", () => stepZoom(1));
  el.zoomOut?.addEventListener("click", () => stepZoom(-1));
  el.toggleExplorer?.addEventListener("click", () => switchDdtView("explorer"));
  document.querySelectorAll(".ddt-view-btn").forEach((button) => {
    button.addEventListener("click", () => switchDdtView(button.dataset.ddtview));
  });
  el.explorerChangeEcu?.addEventListener("click", () => {
    switchDdtView("connection");
    el.ecu?.focus();
  });
  el.explorerSearch?.addEventListener("input", () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => loadRequestList(), 250);
  });
  el.explorerReload?.addEventListener("click", () => loadRequestList());
  el.clearLog?.addEventListener("click", () => {
    el.log.innerHTML = "";
  });

  document.querySelector('.subtool-btn[data-subtool="ddt4all"]')?.addEventListener("click", () => {
    refreshAdapterStatus(false);
    if (!state.cars.length) loadCars();
    setTimeout(() => {
      if (state.zoomMode === "fit") applyZoom();
    }, 60);
  });

  window.addEventListener("resize", () => {
    if (state.zoomMode === "fit") applyZoom();
  });

  if (typeof ResizeObserver !== "undefined" && el.layoutWrap) {
    const observer = new ResizeObserver(() => {
      if (state.zoomMode === "fit") applyZoom();
    });
    observer.observe(el.layoutWrap);
  }
}

async function init() {
  if (!el.car) return;
  loadPrefs();
  bindEvents();
  setBadge("Offline", "info");
  updateSessionButtons();
  switchDdtView(state.ddtView);
  await refreshAdapterStatus(false);
  await loadCars();
  setInterval(() => refreshAdapterStatus(false), 5000);
}

init().catch((err) => {
  log("error", `DDT4all UI failed to initialise: ${err.message}`);
});
