import {
  parseDBCWithMeta,
  parseTrace,
  extractSignal,
  analyzeIdProfile,
  formatHex,
  getSignalBitPositions,
  serializeMessageDBC,
  serializeFullDBC,
} from "./canEngine.js";
import { TimeSeriesChart, drawSparkline, createGaugeSvg } from "./charts.js";
import { parseBlf } from "./blf.js";

const PALETTE = [
  "#38bdf8",
  "#34d399",
  "#fbbf24",
  "#c084fc",
  "#f87171",
  "#fb7185",
  "#22d3ee",
  "#a3e635",
  "#f97316",
  "#818cf8",
];

const CELL_FRAME_IDS = [
  0x5f7, 0x5f4, 0x5f2, 0x5f1, 0x5f0,
  0x5ed, 0x5ea, 0x5d9, 0x5d7, 0x5d6,
  0x5cc, 0x5cb, 0x5c9, 0x5b7, 0x5b5,
  0x5b4, 0x5ac, 0x5ad, 0x5a1, 0x5e0,
];

const DEFAULT_SHORTCUTS = [
  { id: "rec_toggle", action: "Record Start / Stop", key: "r", message: "", editableMsg: false },
  { id: "rec_pause", action: "Record Pause / Resume", key: "p", message: "", editableMsg: false },
  { id: "play_pause", action: "Playback Play / Pause", key: "Space", message: "", editableMsg: false },
  { id: "marker_1", action: "Inject Marker 1", key: "1", message: "Brake Pressed", editableMsg: true },
  { id: "marker_2", action: "Inject Marker 2", key: "2", message: "Throttle / Accel", editableMsg: true },
  { id: "marker_3", action: "Inject Marker 3", key: "3", message: "Steer Left / Right", editableMsg: true },
  { id: "marker_4", action: "Inject Marker 4", key: "4", message: "HVAC Temp / Fan", editableMsg: true },
  { id: "marker_5", action: "Inject Marker 5", key: "5", message: "Gear Shift (P/R/N/D/B)", editableMsg: true },
  { id: "marker_6", action: "Inject Marker 6", key: "6", message: "Door / Tailgate", editableMsg: true },
  { id: "marker_7", action: "Inject Marker 7", key: "7", message: "Lights / Indicator", editableMsg: true },
  { id: "marker_8", action: "Inject Marker 8", key: "8", message: "Charging Plug", editableMsg: true },
  { id: "marker_9", action: "Inject Marker 9", key: "9", message: "Standstill / Idle", editableMsg: true },
  { id: "marker_0", action: "Inject Marker 10", key: "0", message: "Custom Event 0", editableMsg: true },
];

const state = {
  trace: null,
  traceFileMeta: null,
  dbc: new Map(),
  dbcMeta: null,
  dbcFileMeta: null,
  rawDbcText: "",
  dbcName: "",
  traceName: "",
  workspaceList: { traces: [], dbcs: [] },
  profiles: new Map(),

  chartSignals: [],
  gauges: [],
  lastGaugeSignature: "",
  savedLayouts: {},
  selectedLayout: "",
  adapterPrefs: null,
  topConnectBusy: false,
  liveMarkers: [],
  cellResistances: new Map(),
  cellResistanceCalculated: false,
  batteryConfig: {
    sourceMode: "dbc_pattern",
    cellCount: 96,
    dbcPattern: "Cell_",
    packCurrentSignal: "HV_Current_Cand",
    resistanceMinCurrent: 10,
    resistanceMinDelta: 2,
    seqStartId: 0x5f7,
    seqPerFrame: 5,
    seqBits: 12,
    seqScale: 0.001,
    seqOffset: 2.0,
  },

  liveHwMode: false,
  isPlaying: false,
  simTime: 0,
  speed: 1.0,
  windowSec: "full",
  customWindowSec: 15,
  chartZoom: null,
  loop: true,
  lastRafTs: null,
  normalizedChart: false,
  showChartMarkers: true,

  sidebarFilter: "all",
  sidebarSearch: "",
  expandedIds: new Set(),
  selectedDiscId: null,
  editingSigName: null,
  editingValMap: {},
  bitAnchor: null,

  scanData: null,
  adapterSnap: null,
  ledBlinking: false,
  liveRenderDirty: false,
  lastMetaRefreshMs: 0,

  shortcutMode: false,
  bindingShortcutId: null,
  shortcuts: DEFAULT_SHORTCUTS.map((s) => ({ ...s })),
};

const el = {
  activeFilesSummary: document.getElementById("activeFilesSummary"),
  btnTopConnect: document.getElementById("btnTopConnect"),
  btnMainRecStart: document.getElementById("btnMainRecStart"),
  btnMainRecPause: document.getElementById("btnMainRecPause"),
  btnMainRecStop: document.getElementById("btnMainRecStop"),
  mainRecCounter: document.getElementById("mainRecCounter"),
  mainMarkerLabel: document.getElementById("mainMarkerLabel"),
  btnMainMarker: document.getElementById("btnMainMarker"),
  btnExportDbc: document.getElementById("btnExportDbc"),
  btnShortcutMode: document.getElementById("btnShortcutMode"),

  offlineTransportControls: document.getElementById("offlineTransportControls"),
  btnPlayPause: document.getElementById("btnPlayPause"),
  btnReset: document.getElementById("btnReset"),
  speedPreset: document.getElementById("speedPreset"),
  customSpeed: document.getElementById("customSpeed"),
  windowSelect: document.getElementById("windowSelect"),
  customWindowSec: document.getElementById("customWindowSec"),
  chkLoop: document.getElementById("chkLoop"),
  timelineSlider: document.getElementById("timelineSlider"),
  timeReadout: document.getElementById("timeReadout"),
  statusPill: document.getElementById("statusPill"),
  liveBadgePill: document.getElementById("liveBadgePill"),
  recBadgePill: document.getElementById("recBadgePill"),

  btnHideSidebar: document.getElementById("btnHideSidebar"),
  btnShowSidebar: document.getElementById("btnShowSidebar"),
  mainLayout: document.getElementById("mainLayout"),
  sidebarSearch: document.getElementById("sidebarSearch"),
  sidebarList: document.getElementById("sidebarList"),

  mainChart: document.getElementById("mainChart"),
  chartTooltip: document.getElementById("chartTooltip"),
  chartLegend: document.getElementById("chartLegend"),
  chartModeBadge: document.getElementById("chartModeBadge"),
  chkNormalize: document.getElementById("chkNormalize"),
  chkShowMarkers: document.getElementById("chkShowMarkers"),
  btnClearChart: document.getElementById("btnClearChart"),
  btnResetZoom: document.getElementById("btnResetZoom"),
  chartZoomBadge: document.getElementById("chartZoomBadge"),
  btnClearGauges: document.getElementById("btnClearGauges"),
  gaugesGrid: document.getElementById("gaugesGrid"),
  layoutSelect: document.getElementById("layoutSelect"),
  btnLoadLayout: document.getElementById("btnLoadLayout"),
  btnSaveLayout: document.getElementById("btnSaveLayout"),
  btnDeleteLayout: document.getElementById("btnDeleteLayout"),

  // Files & Metadata Tab
  wsTraceSelect: document.getElementById("wsTraceSelect"),
  wsDbcSelect: document.getElementById("wsDbcSelect"),
  uploadTrace: document.getElementById("uploadTrace"),
  uploadDbc: document.getElementById("uploadDbc"),
  btnLoadLog: document.getElementById("btnLoadLog"),
  btnLoadDbc: document.getElementById("btnLoadDbc"),
  btnRefreshWorkspace: document.getElementById("btnRefreshWorkspace"),
  btnExportDbcFilesTab: document.getElementById("btnExportDbcFilesTab"),
  btnExportCandump: document.getElementById("btnExportCandump"),
  logMetaGrid: document.getElementById("logMetaGrid"),
  dbcMetaGrid: document.getElementById("dbcMetaGrid"),
  dbcPreviewBody: document.getElementById("dbcPreviewBody"),

  // Adapter Setup UI
  adpConnBadge: document.getElementById("adpConnBadge"),
  adpStreamBadge: document.getElementById("adpStreamBadge"),
  adpTransport: document.getElementById("adpTransport"),
  adpDeviceSelect: document.getElementById("adpDeviceSelect"),
  btnScanAdapters: document.getElementById("btnScanAdapters"),
  btnConnectAdapter: document.getElementById("btnConnectAdapter"),
  btnDisconnectAdapter: document.getElementById("btnDisconnectAdapter"),
  btnReleaseSerial: document.getElementById("btnReleaseSerial"),
  btnIdentifyLed: document.getElementById("btnIdentifyLed"),
  adpFirmwareInfo: document.getElementById("adpFirmwareInfo"),

  cfgNomBaud: document.getElementById("cfgNomBaud"),
  cfgNomSample: document.getElementById("cfgNomSample"),
  cfgBusMode: document.getElementById("cfgBusMode"),
  cfgEnableFd: document.getElementById("cfgEnableFd"),
  cfgDataBaud: document.getElementById("cfgDataBaud"),
  cfgDataSample: document.getElementById("cfgDataSample"),
  cfgRetransmit: document.getElementById("cfgRetransmit"),
  cfgAutoRecover: document.getElementById("cfgAutoRecover"),
  cfgTermination: document.getElementById("cfgTermination"),
  btnStartLive: document.getElementById("btnStartLive"),
  btnStopLive: document.getElementById("btnStopLive"),
  btnRecoverBus: document.getElementById("btnRecoverBus"),
  adpTimingReadout: document.getElementById("adpTimingReadout"),

  recStatusBadge: document.getElementById("recStatusBadge"),
  recFormat: document.getElementById("recFormat"),
  recFileName: document.getElementById("recFileName"),
  btnRecStart: document.getElementById("btnRecStart"),
  btnRecPause: document.getElementById("btnRecPause"),
  btnRecStop: document.getElementById("btnRecStop"),
  recStatsText: document.getElementById("recStatsText"),

  busHealthBadge: document.getElementById("busHealthBadge"),
  statRxCount: document.getElementById("statRxCount"),
  statFdCount: document.getElementById("statFdCount"),
  statTxCount: document.getElementById("statTxCount"),
  statErrCounts: document.getElementById("statErrCounts"),
  statBusloadText: document.getElementById("statBusloadText"),
  statBusloadBar: document.getElementById("statBusloadBar"),
  adpLogBox: document.getElementById("adpLogBox"),

  txCanId: document.getElementById("txCanId"),
  txExt: document.getElementById("txExt"),
  txFdf: document.getElementById("txFdf"),
  txBrs: document.getElementById("txBrs"),
  txRtr: document.getElementById("txRtr"),
  txDataHex: document.getElementById("txDataHex"),
  btnSendTx: document.getElementById("btnSendTx"),

  // DBC Editor & Discovery UI
  discFilter: document.getElementById("discFilter"),
  discSearch: document.getElementById("discSearch"),
  btnAddCustomId: document.getElementById("btnAddCustomId"),
  discTableBody: document.getElementById("discTableBody"),

  pgTitle: document.getElementById("pgTitle"),
  pgE2eBadge: document.getElementById("pgE2eBadge"),
  pgE2eDetail: document.getElementById("pgE2eDetail"),
  btnSaveDbcToFile: document.getElementById("btnSaveDbcToFile"),

  edMsgName: document.getElementById("edMsgName"),
  edMsgDlc: document.getElementById("edMsgDlc"),
  edMsgTx: document.getElementById("edMsgTx"),
  edMsgComment: document.getElementById("edMsgComment"),
  btnSaveMsg: document.getElementById("btnSaveMsg"),

  btnNewSignal: document.getElementById("btnNewSignal"),
  splitByteIdx: document.getElementById("splitByteIdx"),
  btnSplitFlags: document.getElementById("btnSplitFlags"),
  msgSignalsList: document.getElementById("msgSignalsList"),

  pgAscii: document.getElementById("pgAscii"),
  bitMatrix: document.getElementById("bitMatrix"),
  pgOverlapWarn: document.getElementById("pgOverlapWarn"),

  pgName: document.getElementById("pgName"),
  pgStart: document.getElementById("pgStart"),
  pgLen: document.getElementById("pgLen"),
  pgEndian: document.getElementById("pgEndian"),
  pgSigned: document.getElementById("pgSigned"),
  pgScale: document.getElementById("pgScale"),
  pgOffset: document.getElementById("pgOffset"),
  pgUnit: document.getElementById("pgUnit"),
  pgMin: document.getElementById("pgMin"),
  pgMax: document.getElementById("pgMax"),
  pgRx: document.getElementById("pgRx"),
  btnAutoMinMax: document.getElementById("btnAutoMinMax"),
  pgSigComment: document.getElementById("pgSigComment"),

  pgBitStripWrap: document.getElementById("pgBitStripWrap"),
  pgBitStrip: document.getElementById("pgBitStrip"),
  btnPresetBoolVal: document.getElementById("btnPresetBoolVal"),
  btnAddValEntry: document.getElementById("btnAddValEntry"),
  valTableRows: document.getElementById("valTableRows"),

  pgStats: document.getElementById("pgStats"),
  pgSparkline: document.getElementById("pgSparkline"),
  pgPlotBtn: document.getElementById("pgPlotBtn"),
  pgGaugeBtn: document.getElementById("pgGaugeBtn"),
  pgBitfieldGaugeBtn: document.getElementById("pgBitfieldGaugeBtn"),
  pgSaveBtn: document.getElementById("pgSaveBtn"),
  pgQuickFlagBtn: document.getElementById("pgQuickFlagBtn"),
  pgDbcSnippet: document.getElementById("pgDbcSnippet"),

  cellsGrid: document.getElementById("cellsGrid"),
  cellPackStats: document.getElementById("cellPackStats"),
  batSourceMode: document.getElementById("batSourceMode"),
  batCellCount: document.getElementById("batCellCount"),
  batDbcPattern: document.getElementById("batDbcPattern"),
  batSeqStartId: document.getElementById("batSeqStartId"),
  batSeqPerFrame: document.getElementById("batSeqPerFrame"),
  batSeqBits: document.getElementById("batSeqBits"),
  batSeqScale: document.getElementById("batSeqScale"),
  batSeqOffset: document.getElementById("batSeqOffset"),
  batPackCurrentSignal: document.getElementById("batPackCurrentSignal"),
  batResistanceMinCurrent: document.getElementById("batResistanceMinCurrent"),
  batResistanceMinDelta: document.getElementById("batResistanceMinDelta"),
  btnCalcCellResistance: document.getElementById("btnCalcCellResistance"),
  cellResistanceResult: document.getElementById("cellResistanceResult"),
  btnApplyBatConfig: document.getElementById("btnApplyBatConfig"),

  repTraceSelect: document.getElementById("repTraceSelect"),
  repSpeed: document.getElementById("repSpeed"),
  repLoop: document.getElementById("repLoop"),
  repFilterIds: document.getElementById("repFilterIds"),
  btnRepStart: document.getElementById("btnRepStart"),
  btnRepPause: document.getElementById("btnRepPause"),
  btnRepStop: document.getElementById("btnRepStop"),
  repStatusBadge: document.getElementById("repStatusBadge"),
  repStatusText: document.getElementById("repStatusText"),
  repProgressBar: document.getElementById("repProgressBar"),

  btnSaveShortcuts: document.getElementById("btnSaveShortcuts"),
  btnResetShortcuts: document.getElementById("btnResetShortcuts"),
  shortcutsTableBody: document.getElementById("shortcutsTableBody"),
  shortcutCheatSheet: document.getElementById("shortcutCheatSheet"),
  shortcutCheatBody: document.getElementById("shortcutCheatBody"),
};

const chart = new TimeSeriesChart(el.mainChart, el.chartTooltip, {
  onZoom: handleChartZoom,
  onSeek: handleChartSeek,
  onResetZoom: () => resetChartZoom(),
});

// ---------------------------------------------------------------------------
// Initialization & Independent File Loading
// ---------------------------------------------------------------------------

async function init() {
  bindEvents();
  connectSse();
  state.selectedLayout = localStorage.getItem("xcb.selectedLayout") || "";
  loadAdapterPrefs();
  await fetchSavedLayouts();
  await loadWorkspaceList(true);
  if (state.selectedLayout && state.savedLayouts[state.selectedLayout]) {
    applySavedLayout(state.selectedLayout);
  } else if (state.selectedLayout) {
    state.selectedLayout = "";
    localStorage.removeItem("xcb.selectedLayout");
    renderLayoutSelect();
  }
  await Promise.all([scanAdapters(), fetchShortcuts()]);
  requestAnimationFrame(rafLoop);
}

async function loadWorkspaceList(autoLoad = false) {
  try {
    const res = await fetch("/api/workspace-files");
    const data = await res.json();
    state.workspaceList = data;

    const prevTrace = el.wsTraceSelect.value;
    const prevRepTrace = el.repTraceSelect.value;
    const prevDbc = el.wsDbcSelect.value;

    const traceOpts = data.traces
      .map((f) => `<option value="${escapeHtml(f.name)}">${escapeHtml(f.name)} (${(f.size / 1024).toFixed(0)} KB)</option>`)
      .join("");
    el.wsTraceSelect.innerHTML = traceOpts;
    el.repTraceSelect.innerHTML = traceOpts;
    el.wsDbcSelect.innerHTML = data.dbcs
      .map((f) => `<option value="${escapeHtml(f.name)}">${escapeHtml(f.name)} (${(f.size / 1024).toFixed(0)} KB)</option>`)
      .join("");

    if (!autoLoad) {
      if (prevTrace && data.traces.some((t) => t.name === prevTrace)) el.wsTraceSelect.value = prevTrace;
      if (prevRepTrace && data.traces.some((t) => t.name === prevRepTrace)) el.repTraceSelect.value = prevRepTrace;
      if (prevDbc && data.dbcs.some((d) => d.name === prevDbc)) el.wsDbcSelect.value = prevDbc;
      return;
    }

    const preferredDbc = data.dbcs.find((d) => d.name === "megane-etech-xcb.dbc") || data.dbcs[0];
    if (preferredDbc) {
      el.wsDbcSelect.value = preferredDbc.name;
      await loadDbcFromWorkspace(preferredDbc.name);
    }

    if (data.traces.length > 0) {
      await loadLogFromWorkspace(el.wsTraceSelect.value);
    }
  } catch (err) {
    console.warn("Workspace list unavailable:", err);
  }
}

async function loadLogFromWorkspace(traceName) {
  if (!traceName) return;
  const isBlf = /\.blf$/i.test(traceName);
  const response = await fetch(`/api/workspace-file?name=${encodeURIComponent(traceName)}`);
  let trace;
  let size;
  if (isBlf) {
    const buffer = await response.arrayBuffer();
    size = buffer.byteLength;
    trace = await parseBlf(buffer);
  } else {
    const text = await response.text();
    size = text.length;
    trace = parseTrace(text);
  }
  const fileInfo = state.workspaceList.traces.find((t) => t.name === traceName) || { name: traceName, size, mtime: "" };
  applyTraceObject(trace, traceName, fileInfo);
}

async function loadDbcFromWorkspace(dbcName) {
  if (!dbcName) return;
  const text = await fetch(`/api/workspace-file?name=${encodeURIComponent(dbcName)}`).then((r) => r.text());
  const fileInfo = state.workspaceList.dbcs.find((d) => d.name === dbcName) || { name: dbcName, size: text.length, mtime: "" };
  applyDbcText(text, dbcName, fileInfo);
}

function applyDbcText(text, name, fileInfo = null) {
  state.rawDbcText = text;
  state.dbcName = name;
  state.dbcFileMeta = fileInfo || { name, size: text.length, mtime: "" };

  const parsed = parseDBCWithMeta(text);
  state.dbc = parsed.messages;
  state.dbcMeta = parsed.meta;

  if (state.selectedDiscId !== null) {
    loadIdIntoEditor(state.selectedDiscId);
  }
  refreshAllAfterLoad();
}

function applyTraceText(text, name, fileInfo = null) {
  applyTraceObject(parseTrace(text), name, fileInfo || { name, size: text.length, mtime: "" });
}

function applyTraceObject(trace, name, fileInfo = null) {
  state.liveHwMode = false;
  state.liveMarkers = [];
  el.liveBadgePill.style.display = "none";

  state.trace = trace;
  resetCellResistanceResult();
  state.traceName = name;
  state.traceFileMeta = fileInfo || { name, size: 0, mtime: "" };
  state.profiles.clear();
  for (const [cid, flist] of state.trace.byId.entries()) {
    state.profiles.set(cid, analyzeIdProfile(flist, state.trace.duration));
  }

  state.isPlaying = false;
  state.chartZoom = null;
  updateChartZoomUi();
  el.btnPlayPause.textContent = "Play";
  state.simTime = state.trace.tEnd;
  el.timelineSlider.min = String(state.trace.tStart);
  el.timelineSlider.max = String(Math.max(state.trace.tEnd, state.trace.tStart + 0.001));
  el.timelineSlider.value = String(state.simTime);

  const firstId =
    Array.from(state.trace.byId.keys())
      .sort((a, b) => a - b)
      .find((cid) => state.dbc.has(cid)) ??
    Array.from(state.trace.byId.keys()).sort((a, b) => a - b)[0];
  if (firstId !== undefined) {
    loadIdIntoEditor(firstId);
  }

  refreshAllAfterLoad();
}

function recomputeDbcMeta() {
  let signalCount = 0;
  let valCount = 0;
  let fdMessages = 0;
  const nodeSet = new Set(state.dbcMeta?.nodes || []);
  for (const m of state.dbc.values()) {
    signalCount += m.signals.length;
    valCount += Object.keys(m.values || {}).length;
    if (m.dlc > 8) fdMessages++;
    if (m.txNode && m.txNode !== "Vector__XXX") nodeSet.add(m.txNode);
  }
  state.dbcMeta = {
    version: state.dbcMeta?.version || "XCB_0.1",
    fileComment: state.dbcMeta?.fileComment || "",
    nodes: Array.from(nodeSet),
    messageCount: state.dbc.size,
    signalCount,
    valCount,
    fdMessages,
  };
}

function refreshAllAfterLoad() {
  recomputeDbcMeta();
  el.activeFilesSummary.textContent = `Log: ${state.liveHwMode ? "LIVE STREAM" : state.traceName || "none"}  |  DBC: ${state.dbcName || "none"}`;

  if (state.trace) {
    const matched = Array.from(state.trace.byId.keys()).filter((c) => state.dbc.has(c)).length;
    el.statusPill.textContent = state.liveHwMode
      ? `LIVE: ${state.trace.frames.length.toLocaleString()} buf | ${state.trace.byId.size} IDs (${matched} DBC)`
      : `${state.trace.frames.length.toLocaleString()} frames | ${state.trace.byId.size} IDs (${matched} DBC)`;
  }

  renderFileMetadata();
  renderSidebar();
  renderDiscoveryTable();
  renderEditorAll();
  renderChartAndGauges();
  renderBatteryMap();
  updateTimeReadout();
}

function renderFileMetadata() {
  if (state.trace && !state.liveHwMode) {
    const t = state.trace;
    const m = t.meta || {};
    const fm = state.traceFileMeta || {};
    const rate = t.duration > 0 ? (t.frames.length / t.duration).toFixed(1) : "0";
    const matchedIds = Array.from(t.byId.keys()).filter((c) => state.dbc.has(c)).length;
    const unmappedIds = t.byId.size - matchedIds;

    let wallStart = m.headerDate || "-";
    let wallEnd = "-";
    if ((m.format?.startsWith("candump") || m.format?.startsWith("BLF")) && m.rawTStart && m.rawTStart > 1e9) {
      wallStart = new Date(m.rawTStart * 1000).toISOString();
      wallEnd = new Date(m.rawTEnd * 1000).toISOString();
    }

    const logRows = [
      ["Filename", fm.name || state.traceName || "-"],
      ["File Size", fm.size ? `${(fm.size / 1024).toFixed(1)} KB (${fm.size.toLocaleString()} B)` : "-"],
      ["Modified", fm.mtime ? new Date(fm.mtime).toLocaleString() : "-"],
      ["Detected Format", m.format || "unknown"],
      ["Wall-Clock Start", wallStart],
      ["Wall-Clock End", wallEnd],
      ["Duration", `${t.duration.toFixed(3)} s`],
      ["Total Frames", `${t.frames.length.toLocaleString()} (${rate} fps)`],
      ["Classic / CAN-FD", `${(m.classicCount || 0).toLocaleString()} / ${(m.fdCount || 0).toLocaleString()}`],
      ["Unique CAN IDs", `${t.byId.size}`],
      ["DBC Mapped / Unmapped", `${matchedIds} / ${unmappedIds}`],
      ["Out-of-Order Timestamps", `${m.negativeDtCount || 0} (auto-sorted)`],
      ["Embedded Markers", `${(m.markers || []).length}`],
    ];
    el.logMetaGrid.innerHTML = logRows
      .map(([k, v]) => `<div class="kv-item"><span class="kv-k">${escapeHtml(k)}</span><span class="kv-v">${escapeHtml(v)}</span></div>`)
      .join("");
  } else if (state.liveHwMode) {
    el.logMetaGrid.innerHTML = `<div style="color:var(--green);grid-column:span 2;">Live Hardware Stream active (${state.trace?.frames.length || 0} frames buffered in memory). Load a saved log file anytime to switch to offline playback.</div>`;
  } else {
    el.logMetaGrid.innerHTML = `<div style="color:var(--text-muted);grid-column:span 2;">Select or upload a CAN log file to inspect metadata.</div>`;
  }

  if (state.dbcMeta) {
    const dm = state.dbcMeta;
    const fm = state.dbcFileMeta || {};
    const matchedIds = state.trace ? Array.from(state.trace.byId.keys()).filter((c) => state.dbc.has(c)).length : 0;
    const dbcRows = [
      ["Filename", fm.name || state.dbcName || "-"],
      ["File Size", fm.size ? `${(fm.size / 1024).toFixed(1)} KB (${fm.size.toLocaleString()} B)` : "-"],
      ["Modified", fm.mtime ? new Date(fm.mtime).toLocaleString() : "-"],
      ["DBC Version", dm.version || "(empty)"],
      ["Messages (BO_)", `${dm.messageCount}`],
      ["Signals (SG_)", `${dm.signalCount}`],
      ["Value Tables (VAL_)", `${dm.valCount}`],
      ["FD Messages (DLC>8)", `${dm.fdMessages}`],
      ["ECU Nodes (BU_)", dm.nodes.length ? dm.nodes.join(", ") : "Vector__XXX"],
      ["Trace Coverage", state.trace ? `${matchedIds} / ${state.trace.byId.size} IDs matched` : "No log loaded"],
    ];
    el.dbcMetaGrid.innerHTML = dbcRows
      .map(([k, v]) => `<div class="kv-item"><span class="kv-k">${escapeHtml(k)}</span><span class="kv-v">${escapeHtml(v)}</span></div>`)
      .join("");

    const msgs = Array.from(state.dbc.values()).sort((a, b) => a.canId - b.canId);
    el.dbcPreviewBody.innerHTML = msgs
      .slice(0, 250)
      .map((m) => {
        const hex = `0x${m.canId.toString(16).toUpperCase().padStart(3, "0")}`;
        return `
          <tr>
            <td>${hex} (${m.canId})</td>
            <td>${escapeHtml(m.name)}</td>
            <td>${m.dlc}</td>
            <td>${escapeHtml(m.txNode)}</td>
            <td>${m.signals.length}</td>
            <td style="font-family:var(--sans);color:var(--text-dim);max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(m.comment || "")}</td>
          </tr>`;
      })
      .join("");
  } else {
    el.dbcMetaGrid.innerHTML = `<div style="color:var(--text-muted);grid-column:span 2;">Select or upload a DBC file to inspect metadata.</div>`;
    el.dbcPreviewBody.innerHTML = "";
  }
}

// ---------------------------------------------------------------------------
// Hardware Adapter SSE Stream & Controls
// ---------------------------------------------------------------------------

function connectSse() {
  const es = new EventSource("/api/live/stream");

  es.addEventListener("snapshot", (ev) => {
    const snap = JSON.parse(ev.data);
    applyAdapterSnapshot(snap);
    if (snap.replay) applyReplayStatus(snap.replay);
  });

  es.addEventListener("replay", (ev) => applyReplayStatus(JSON.parse(ev.data)));

  es.addEventListener("status", (ev) => {
    const data = JSON.parse(ev.data);
    if (state.adapterSnap) {
      state.adapterSnap.busStatus = data.busStatus;
      state.adapterSnap.stats = data.stats;
      state.adapterSnap.recorder = data.recorder;
      applyAdapterSnapshot(state.adapterSnap);
    }
  });

  es.addEventListener("marker", (ev) => {
    const mk = JSON.parse(ev.data);
    const tMarker = state.liveHwMode ? state.simTime : mk.t;
    state.liveMarkers.push({ t: tMarker, label: mk.label });
    state.liveRenderDirty = true;
    renderChartAndGauges();
  });

  es.addEventListener("log", (ev) => {
    const log = JSON.parse(ev.data);
    appendAdapterLog(`[${log.level || "info"}] ${log.message}`);
  });

  es.addEventListener("frames", (ev) => {
    if (!state.liveHwMode || !state.trace) return;
    const batch = JSON.parse(ev.data);
    if (!Array.isArray(batch) || batch.length === 0) return;

    let hasNewId = false;
    // Virtual ECUs and some replay paths can emit frames without an explicit
    // timestamp. Keep the live chart finite/usable by assigning a monotonic
    // fallback instead of poisoning tEnd/simTime with NaN.
    let fallbackT = Number.isFinite(state.trace.tEnd) ? state.trace.tEnd : 0;
    for (const raw of batch) {
      const bytes = hexToUint8(raw.dataHex);
      let frameT = Number(raw.t);
      if (!Number.isFinite(frameT)) {
        frameT = fallbackT + 0.001;
      }
      fallbackT = frameT;
      const fr = {
        t: frameT,
        ch: 1,
        canId: raw.canId,
        dlc: bytes.length,
        data: bytes,
        fdf: Boolean(raw.fdf),
        brs: Boolean(raw.brs),
        esi: Boolean(raw.esi),
      };
      if (fr.fdf) state.trace.meta.hasFd = true;
      state.trace.frames.push(fr);
      if (!state.trace.byId.has(fr.canId)) {
        state.trace.byId.set(fr.canId, []);
        hasNewId = true;
      }
      const list = state.trace.byId.get(fr.canId);
      list.push(fr);
      if (list.length > 4000) list.shift();
      state.trace.tEnd = Math.max(state.trace.tEnd, fr.t);
    }

    if (state.trace.frames.length > 80000) {
      state.trace.frames.splice(0, state.trace.frames.length - 80000);
      state.trace.tStart = state.trace.frames[0].t;
    }
    state.trace.duration = Math.max(0.1, state.trace.tEnd - state.trace.tStart);
    state.simTime = state.trace.tEnd;
    state.liveRenderDirty = true;

    const now = performance.now();
    if (hasNewId || now - state.lastMetaRefreshMs > 900) {
      state.lastMetaRefreshMs = now;
      for (const [cid, flist] of state.trace.byId.entries()) {
        state.profiles.set(cid, analyzeIdProfile(flist, state.trace.duration));
      }
      const matched = Array.from(state.trace.byId.keys()).filter((c) => state.dbc.has(c)).length;
      el.statusPill.textContent = `LIVE: ${state.trace.frames.length.toLocaleString()} buf | ${state.trace.byId.size} IDs (${matched} DBC)`;
      renderSidebar();
      if (document.getElementById("tab-discovery").classList.contains("active")) {
        renderDiscoveryTable();
        renderEditorPreviewOnly();
      }
    }
  });
}

function adapterSettingsFromControls() {
  return {
    transport: el.adpTransport.value,
    target: el.adpDeviceSelect.value || state.adapterPrefs?.target || "",
    nominalBitrate: Number(el.cfgNomBaud.value),
    nominalSamplePct: Number(el.cfgNomSample.value),
    enableFd: el.cfgEnableFd.checked,
    dataBitrate: Number(el.cfgDataBaud.value),
    dataSamplePct: Number(el.cfgDataSample.value),
    mode: el.cfgBusMode.value,
    autoRetransmit: el.cfgRetransmit.checked,
    autoRecover: el.cfgAutoRecover.checked,
    termination: el.cfgTermination.checked,
  };
}

function saveAdapterPrefs() {
  state.adapterPrefs = adapterSettingsFromControls();
  try {
    localStorage.setItem("xcb.adapterPrefs", JSON.stringify(state.adapterPrefs));
  } catch {}
}

function loadAdapterPrefs() {
  let prefs = null;
  try {
    prefs = JSON.parse(localStorage.getItem("xcb.adapterPrefs") || "null");
  } catch {}
  if (!prefs || typeof prefs !== "object") {
    state.adapterPrefs = null;
    return;
  }
  state.adapterPrefs = prefs;
  if (prefs.transport && Array.from(el.adpTransport.options).some((option) => option.value === prefs.transport)) {
    el.adpTransport.value = prefs.transport;
  }
  const setSelect = (input, value) => {
    if (value === undefined || value === null) return;
    if (Array.from(input.options).some((option) => option.value === String(value))) input.value = String(value);
  };
  setSelect(el.cfgNomBaud, prefs.nominalBitrate);
  setSelect(el.cfgNomSample, prefs.nominalSamplePct);
  if (prefs.enableFd !== undefined) el.cfgEnableFd.checked = Boolean(prefs.enableFd);
  setSelect(el.cfgDataBaud, prefs.dataBitrate);
  setSelect(el.cfgDataSample, prefs.dataSamplePct);
  setSelect(el.cfgBusMode, prefs.mode);
  if (prefs.autoRetransmit !== undefined) el.cfgRetransmit.checked = Boolean(prefs.autoRetransmit);
  if (prefs.autoRecover !== undefined) el.cfgAutoRecover.checked = Boolean(prefs.autoRecover);
  if (prefs.termination !== undefined) el.cfgTermination.checked = Boolean(prefs.termination);
  // The device select is populated asynchronously by scanAdapters().
}

function updateTopConnectButton() {
  if (!el.btnTopConnect) return;
  const connected = Boolean(state.adapterSnap?.connected);
  el.btnTopConnect.textContent = state.topConnectBusy ? (connected ? "Disconnecting..." : "Connecting...") : connected ? "Disconnect" : "Connect";
  el.btnTopConnect.disabled = state.topConnectBusy;
  el.btnTopConnect.className = `btn btn-sm ${connected ? "" : "btn-primary"}`;
}

function applyAdapterSnapshot(snap) {
  state.adapterSnap = snap;

  el.adpConnBadge.textContent = snap.connected ? `Connected (${snap.transport})` : "Disconnected";
  el.adpConnBadge.className = snap.connected ? "badge badge-ok" : "badge badge-warn";

  if (el.btnReleaseSerial) {
    el.btnReleaseSerial.style.display = snap.platform === "win32" ? "" : "none";
    el.btnReleaseSerial.disabled = Boolean(snap.connected);
  }

  el.adpStreamBadge.textContent = snap.streaming ? "Streaming Active" : "Bus Closed";
  el.adpStreamBadge.className = snap.streaming ? "badge badge-ok" : "badge badge-info";

  el.liveBadgePill.style.display = snap.streaming && state.liveHwMode ? "inline-flex" : "none";

  if (snap.info) {
    const i = snap.info;
    const limN = i.limits?.nominal;
    const limD = i.limits?.data;
    const rows = [
      ["Transport", i.transport],
      ["Firmware Type", i.firmwareType],
      ["Target Board", i.board],
      ["MCU / DevID", `${i.mcu || ""} ${i.devId || ""}`.trim()],
      ["Firmware Version", i.firmwareVersion],
      ["SLCAN / HW Ver", i.slcanVersion ? `SLCAN ${i.slcanVersion}` : i.hwVersion || "-"],
      ["HAL Version", i.halVersion || "-"],
      ["CAN Clock", `${i.clockMhz || "-"} MHz`],
      ["Quartz Crystal", i.quartz === true ? "Yes" : i.quartz === false ? "No" : "-"],
      ["CAN-FD Support", i.supportsFd ? "Yes (up to 64B)" : "Classic CAN only"],
      ["Channels", `${i.channels || 1}`],
      ["Serial Number", i.serial || "-"],
      ["Pin BOOT0", i.boot0Enabled === true ? "Enabled" : i.boot0Enabled === false ? "Disabled" : "N/A"],
      ["Nominal Limits", limN ? `BRP<=${limN.brp_max} S1<=${limN.seg1_max} S2<=${limN.seg2_max}` : "-"],
      ["FD Data Limits", limD?.brp_max ? `BRP<=${limD.brp_max} S1<=${limD.seg1_max} S2<=${limD.seg2_max}` : "N/A"],
    ];
    el.adpFirmwareInfo.innerHTML = rows
      .map(([k, v]) => `<div class="kv-item"><span class="kv-k">${escapeHtml(k)}</span><span class="kv-v">${escapeHtml(v)}</span></div>`)
      .join("");
  } else {
    el.adpFirmwareInfo.innerHTML = `<div style="color:var(--text-muted);grid-column:span 2;">Connect an adapter (or Virtual Demo) to read ElmüSoft firmware status, MCU clock, capabilities, and hardware limits.</div>`;
  }

  const bs = snap.busStatus || {};
  el.busHealthBadge.textContent = bs.state || "Stopped";
  el.busHealthBadge.className =
    bs.state === "Active"
      ? "badge badge-ok"
      : bs.state === "ErrorWarning" || bs.state === "ErrorPassive"
      ? "badge badge-warn"
      : bs.state === "BusOff"
      ? "badge badge-err"
      : "badge badge-info";

  el.statRxCount.textContent = (snap.stats?.rxTotal || 0).toLocaleString();
  el.statFdCount.textContent = (snap.stats?.fdTotal || 0).toLocaleString();
  el.statTxCount.textContent = (snap.stats?.txTotal || 0).toLocaleString();
  el.statErrCounts.textContent = `${bs.rxErr || 0} / ${bs.txErr || 0}`;
  const load = Math.max(0, Math.min(100, bs.busLoadPct || 0));
  el.statBusloadText.textContent = `${load}%`;
  el.statBusloadBar.style.width = `${load}%`;

  const rec = snap.recorder || {};
  const isRec = Boolean(rec.active);
  const isPaused = Boolean(rec.paused);

  el.recStatusBadge.textContent = isRec ? (isPaused ? `Paused (${rec.fileName})` : `Recording (${rec.fileName})`) : "Idle";
  el.recStatusBadge.className = isRec ? (isPaused ? "badge badge-warn" : "badge badge-err") : "badge badge-info";
  el.recStatsText.textContent = `${(rec.frameCount || 0).toLocaleString()} frames | ${((rec.bytesWritten || 0) / 1024).toFixed(1)} KB`;

  el.btnMainRecStart.disabled = isRec;
  el.btnMainRecPause.disabled = !isRec;
  el.btnMainRecPause.textContent = isPaused ? "Resume" : "Pause";
  el.btnMainRecStop.disabled = !isRec;
  el.mainRecCounter.textContent = isRec ? `${isPaused ? "PAUSED" : "REC"} ${(rec.frameCount || 0).toLocaleString()}` : "Idle";
  el.mainRecCounter.style.color = isRec ? (isPaused ? "var(--amber)" : "var(--red)") : "var(--text-dim)";

  el.btnRecStart.disabled = isRec;
  el.btnRecPause.disabled = !isRec;
  el.btnRecPause.textContent = isPaused ? "Resume" : "Pause";
  el.btnRecStop.disabled = !isRec;

  el.recBadgePill.style.display = isRec ? "inline-flex" : "none";
  el.recBadgePill.innerHTML = isPaused ? `PAUSED` : `<span class="rec-dot"></span> REC`;
  updateTopConnectButton();
}

function appendAdapterLog(text) {
  const ts = new Date().toLocaleTimeString();
  el.adpLogBox.textContent = `${el.adpLogBox.textContent}\n[${ts}] ${text}`.split("\n").slice(-60).join("\n");
  el.adpLogBox.scrollTop = el.adpLogBox.scrollHeight;
}

async function scanAdapters() {
  try {
    const res = await fetch("/api/adapter/scan?transport=all");
    state.scanData = await res.json();
    refreshDeviceSelect();
  } catch (err) {
    appendAdapterLog(`Scan error: ${err.message}`);
  }
}

function refreshDeviceSelect() {
  if (!state.scanData) return;
  const tr = el.adpTransport.value;
  const list = state.scanData[tr] || [];
  if (list.length === 0) {
    el.adpDeviceSelect.innerHTML = `<option value="">No ${tr} devices found</option>`;
  } else {
    el.adpDeviceSelect.innerHTML = list
      .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.label)} — ${escapeHtml(d.detail || d.path)}</option>`)
      .join("");
  }
  const preferred = state.adapterPrefs?.target;
  if (preferred && state.adapterPrefs?.transport === el.adpTransport.value) {
    const option = Array.from(el.adpDeviceSelect.options).find((entry) => entry.value === preferred);
    if (option) el.adpDeviceSelect.value = preferred;
  }
}

async function apiPost(url, body = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// Playback & Live Rendering Loop
// ---------------------------------------------------------------------------

function rafLoop(ts) {
  if (state.lastRafTs === null) state.lastRafTs = ts;
  const dtSec = Math.min(0.1, (ts - state.lastRafTs) / 1000);
  state.lastRafTs = ts;

  if (state.liveHwMode) {
    if (state.liveRenderDirty) {
      state.liveRenderDirty = false;
      updateTimeReadout();
      renderChartAndGauges();
      renderBatteryMap();
    }
  } else if (state.isPlaying && state.trace && state.trace.duration > 0) {
    state.simTime += dtSec * state.speed;
    if (state.simTime >= state.trace.tEnd) {
      if (state.loop) state.simTime = state.trace.tStart;
      else {
        state.simTime = state.trace.tEnd;
        state.isPlaying = false;
        el.btnPlayPause.textContent = "Play";
      }
    }
    el.timelineSlider.value = String(state.simTime);
    updateTimeReadout();
    renderChartAndGauges();
    renderBatteryMap();
  }

  requestAnimationFrame(rafLoop);
}

function updateTimeReadout() {
  el.offlineTransportControls.style.display = state.liveHwMode ? "none" : "flex";

  if (!state.trace) return;
  if (state.liveHwMode) {
    el.timeReadout.textContent = `LIVE ${state.simTime.toFixed(1)}s`;
    el.chartModeBadge.textContent = "LIVE HARDWARE STREAM";
    el.chartModeBadge.className = "badge badge-ok";
    return;
  }
  el.timeReadout.textContent = `${state.simTime.toFixed(3)} / ${state.trace.tEnd.toFixed(3)}s`;
  el.chartModeBadge.textContent = state.isPlaying
    ? `Simulated Stream (${state.speed}x)`
    : state.simTime < state.trace.tEnd - 0.001
    ? `Paused @ ${state.simTime.toFixed(2)}s`
    : "Full Trace";
  el.chartModeBadge.className = state.isPlaying ? "badge badge-ok" : "badge badge-info";
}

function findLatestFrameUpTo(flist, tMax) {
  if (!flist || flist.length === 0) return null;
  if (flist[0].t > tMax) return null;
  let lo = 0;
  let hi = flist.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (flist[mid].t <= tMax) lo = mid;
    else hi = mid - 1;
  }
  return flist[lo];
}

// ---------------------------------------------------------------------------
// Chart & Gauges Management
// ---------------------------------------------------------------------------

function addSignalToChart(canId, sigDef, render = true) {
  const key = `${canId}:${sigDef.name}`;
  const existingIdx = state.chartSignals.findIndex((s) => s.key === key);
  const hex = `0x${canId.toString(16).toUpperCase().padStart(3, "0")}`;
  if (existingIdx >= 0) {
    state.chartSignals[existingIdx].sigDef = { ...sigDef };
  } else {
    const color = PALETTE[state.chartSignals.length % PALETTE.length];
    state.chartSignals.push({
      key,
      canId,
      sigDef: { ...sigDef },
      color,
      label: `${hex} ${sigDef.name}`,
    });
  }
  if (render) {
    renderSidebar();
    renderChartAndGauges();
  }
}

function removeSignalFromChart(key) {
  state.chartSignals = state.chartSignals.filter((s) => s.key !== key);
  renderSidebar();
  renderChartAndGauges();
}

function addSignalToGauge(canId, sigDef, minOverride = null, maxOverride = null, render = true, viewMode = "arc") {
  const resolvedMode = viewMode === "bitfield" ? "bitfield" : "arc";
  const key = `${canId}:${sigDef.name}:${resolvedMode}`;
  const existing = state.gauges.find((g) => g.key === key);
  if (existing) {
    existing.sigDef = { ...sigDef };
    if (render) {
      renderSidebar();
      renderChartAndGauges();
    }
    return;
  }
  const color = PALETTE[(state.gauges.length + 2) % PALETTE.length];

  let mn = minOverride;
  let mx = maxOverride;
  if (mn === null || mx === null) {
    const flist = state.trace?.byId.get(canId) || [];
    const vals = flist.map((f) => extractSignal(f.data, sigDef).phys);
    if (vals.length) {
      const dataMin = Math.min(...vals);
      const dataMax = Math.max(...vals);
      if (mn === null) mn = dataMin === dataMax ? Math.floor(dataMin - Math.max(5, Math.abs(dataMin) * 0.2)) : dataMin;
      if (mx === null) mx = dataMin === dataMax ? Math.ceil(dataMax + Math.max(5, Math.abs(dataMax) * 0.2)) : dataMax;
    } else {
      mn = 0;
      mx = 100;
    }
  }

  state.gauges.push({ key, canId, sigDef: { ...sigDef }, color, min: mn, max: mx, viewMode: resolvedMode });
  if (render) {
    renderSidebar();
    renderChartAndGauges();
  }
}

function removeGauge(key) {
  state.gauges = state.gauges.filter((g) => g.key !== key);
  state.lastGaugeSignature = "";
  renderSidebar();
  if (document.getElementById("tab-discovery").classList.contains("active")) {
    renderEditorPreviewOnly();
  }
  renderChartAndGauges();
}

function chartMarkerLabel(label) {
  const text = String(label || "");
  if (!text.startsWith("DDT4ALL_JSON ")) return text;
  try {
    const data = JSON.parse(text.slice("DDT4ALL_JSON ".length));
    const screen = String(data.screen || data.ecu?.name || "ECU").trim();
    const count = Array.isArray(data.values) ? data.values.length : 0;
    return `DDT4ALL ${screen} (${count} value${count === 1 ? "" : "s"})`;
  } catch {
    return "DDT4ALL values";
  }
}

function getActiveWindowDurationSec() {
  if (state.windowSec === "full") return null;
  if (state.windowSec === "custom") return Math.max(0.5, Number(state.customWindowSec) || 15);
  return Math.max(0.5, Number(state.windowSec) || 5);
}

function clampChartTime(t) {
  if (!state.trace) return 0;
  return Math.max(state.trace.tStart, Math.min(state.trace.tEnd, Number(t) || 0));
}

function updateChartZoomUi() {
  if (!el.chartZoomBadge || !el.btnResetZoom) return;
  const active = Boolean(state.chartZoom);
  el.chartZoomBadge.style.display = active ? "inline-flex" : "none";
  el.btnResetZoom.disabled = !active;
  if (active) {
    el.chartZoomBadge.textContent = `ZOOM ${(state.chartZoom.tMax - state.chartZoom.tMin).toFixed(2)}s`;
  }
}

function resetChartZoom(render = true) {
  state.chartZoom = null;
  updateChartZoomUi();
  if (render) renderChartAndGauges();
}

function handleChartZoom(t1, t2) {
  if (!state.trace || state.liveHwMode) return;
  const a = clampChartTime(Math.min(t1, t2));
  const b = clampChartTime(Math.max(t1, t2));
  if (b - a < 0.02) {
    handleChartSeek(b);
    return;
  }
  state.chartZoom = { tMin: a, tMax: b };
  state.isPlaying = false;
  el.btnPlayPause.textContent = "Play";
  state.simTime = b;
  el.timelineSlider.value = String(state.simTime);
  updateTimeReadout();
  renderChartAndGauges();
  renderBatteryMap();
}

function handleChartSeek(t) {
  if (!state.trace || state.liveHwMode) return;
  state.isPlaying = false;
  el.btnPlayPause.textContent = "Play";
  state.simTime = clampChartTime(t);
  el.timelineSlider.value = String(state.simTime);
  updateTimeReadout();
  renderChartAndGauges();
  renderBatteryMap();
}

function renderChartAndGauges() {
  if (!state.trace) return;

  let tMin;
  let tMax;
  if (state.chartZoom && !state.liveHwMode) {
    tMin = clampChartTime(state.chartZoom.tMin);
    tMax = clampChartTime(state.chartZoom.tMax);
    if (tMax <= tMin) tMax = Math.min(state.trace.tEnd, tMin + 0.1);
  } else {
    const winSec = getActiveWindowDurationSec();
    if (winSec === null) {
      // "Full" always means the complete loaded trace, independent of the
      // playback/click cursor. Using tMax = simTime made Full stop at the
      // cursor (e.g. 0..136 s) instead of showing the whole drive.
      tMin = state.trace.tStart;
      tMax = state.trace.tEnd;
    } else {
      tMax = state.simTime;
      tMin = Math.max(state.trace.tStart, tMax - winSec);
    }
  }
  updateChartZoomUi();

  const series = state.chartSignals.map((item) => {
    const flist = state.trace.byId.get(item.canId) || [];
    const points = [];
    // Start one frame before the visible range so 1 Hz and slower signals
    // hold their last known value at the left edge of the chart.
    let lo = 0;
    let hi = flist.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (flist[mid].t < tMin) lo = mid + 1;
      else hi = mid;
    }
    let startIdx = Math.max(0, lo - 1);
    for (let i = startIdx; i < flist.length; i++) {
      const fr = flist[i];
      if (fr.t > tMax) break;
      const { phys } = extractSignal(fr.data, item.sigDef);
      points.push({ t: fr.t, v: phys });
    }
    // Hold the last known value to the right edge. This matters for 1 Hz
    // signals (and slower) when a click/zoom lands between two frames.
    if (points.length > 0) {
      const last = points[points.length - 1];
      if (last.t < tMax) points.push({ t: tMax, v: last.v });
    }
    return {
      id: item.key,
      label: item.label,
      unit: item.sigDef.unit,
      color: item.color,
      points,
    };
  });

  const sourceMarkers = state.liveHwMode
    ? state.liveMarkers
    : state.trace.meta?.markers || [];
  const markers = state.showChartMarkers
    ? sourceMarkers.map((marker) => ({ ...marker, label: chartMarkerLabel(marker.label) }))
    : [];

  chart.setData({
    series,
    markers,
    tMin,
    tMax: Math.max(tMax, tMin + 0.1),
    cursorT: !state.liveHwMode && state.simTime < state.trace.tEnd ? state.simTime : null,
    normalized: state.normalizedChart,
  });

  // Do not rebuild the legend on every live frame. Replacing the buttons
  // between pointerdown and click makes the first click appear to be lost.
  const legendSignature = state.chartSignals.map((s) => `${s.key}|${s.color}|${s.label}`).join(";");
  if (el.chartLegend.dataset.signature !== legendSignature) {
    el.chartLegend.dataset.signature = legendSignature;
    el.chartLegend.innerHTML = state.chartSignals
      .map(
        (s) => `
      <span class="legend-pill">
        <span class="tt-dot" style="background:${s.color}"></span>
        <span>${escapeHtml(s.label)}</span>
        <button data-remove-chart="${escapeHtml(s.key)}" title="Remove from chart">&times;</button>
      </span>`
      )
      .join("");
  }

  if (state.gauges.length === 0) {
    state.lastGaugeSignature = "";
    el.gaugesGrid.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:12px;">Click "+Gauge" or "+Bits" on any signal in the sidebar or DBC Editor to add gauges or bitfield views here.</div>`;
    return;
  }

  // Only rebuild gauge cards DOM when the list/modes/bounds structure changes, so clicks & inputs stay stable at 60fps
  const sigStr = state.gauges.map((g) => `${g.key}:${g.viewMode}:${g.sigDef.start}:${g.sigDef.length}`).join("|");
  if (state.lastGaugeSignature !== sigStr) {
    state.lastGaugeSignature = sigStr;
    el.gaugesGrid.innerHTML = state.gauges
      .map((g) => {
        const hex = `0x${g.canId.toString(16).toUpperCase().padStart(3, "0")}`;
        if (g.viewMode === "bitfield") {
          return `
            <div class="gauge-card bitfield-card" data-gauge-card="${escapeHtml(g.key)}">
              <button type="button" class="gauge-mode-btn" data-toggle-gauge-mode="${escapeHtml(g.key)}" title="Switch between Bitfield view and Radial Arc Gauge">Arc</button>
              <button type="button" class="gauge-remove" data-remove-gauge="${escapeHtml(g.key)}" title="Remove bitfield card">&times;</button>
              <div style="text-align:center;">
                <div class="gauge-title" style="max-width:100%;padding:0 24px;" title="${escapeHtml(g.sigDef.name)}">${escapeHtml(g.sigDef.name)}</div>
                <div class="gauge-sub" data-bf-sub>${hex} · ${g.sigDef.start}|${g.sigDef.length}</div>
              </div>
              <div class="bf-enum-pill" data-bf-pill>--</div>
              <div class="bf-bits-grid" data-bf-bits></div>
              <div class="bf-val-list" data-bf-vals></div>
            </div>
          `;
        }
        return `
          <div class="gauge-card" data-gauge-card="${escapeHtml(g.key)}">
            <button type="button" class="gauge-mode-btn" data-toggle-gauge-mode="${escapeHtml(g.key)}" title="Switch to Bitfield &amp; Enum View">Bits</button>
            <button type="button" class="gauge-remove" data-remove-gauge="${escapeHtml(g.key)}" title="Remove gauge">&times;</button>
            <div class="gauge-title" title="${escapeHtml(g.sigDef.name)}">${escapeHtml(g.sigDef.name)}</div>
            <div class="gauge-sub" data-arc-sub>${hex}</div>
            <div data-arc-svg></div>
            <div class="gauge-bounds-edit">
              <input type="number" step="any" value="${g.min}" data-gauge-min="${escapeHtml(g.key)}" title="Minimum scale value for this gauge" />
              <input type="number" step="any" value="${g.max}" data-gauge-max="${escapeHtml(g.key)}" title="Maximum scale value for this gauge" />
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Update live values in-place on existing card nodes
  for (const g of state.gauges) {
    const card = el.gaugesGrid.querySelector(`[data-gauge-card="${CSS.escape(g.key)}"]`);
    if (!card) continue;

    const flist = state.trace.byId.get(g.canId) || [];
    const fr = findLatestFrameUpTo(flist, state.simTime);
    const dec = fr ? extractSignal(fr.data, g.sigDef) : null;
    const val = dec ? dec.phys : NaN;
    const raw = dec ? dec.raw : 0;
    const hex = `0x${g.canId.toString(16).toUpperCase().padStart(3, "0")}`;
    const msg = state.dbc.get(g.canId);
    const valMap = msg?.values?.[g.sigDef.name] || {};
    const lbl = dec && valMap[raw] ? valMap[raw] : "";

    if (g.viewMode === "bitfield") {
      const bitPositions = getSignalBitPositions(g.sigDef, 64);
      const bitLen = Math.min(32, g.sigDef.length);
      const bitCells = [];
      for (let b = bitLen - 1; b >= 0; b--) {
        const isOn = dec ? ((raw >>> b) & 1) === 1 : false;
        const dbcBit = bitPositions[bitLen - 1 - b];
        bitCells.push(
          `<div class="bf-bit ${isOn ? "on" : ""}" title="Signal bit b${b} (DBC bit ${dbcBit ?? "?"}): ${isOn ? 1 : 0}">b${b}<br>${isOn ? "1" : "0"}</div>`
        );
      }
      const enumEntries = Object.entries(valMap).sort((a, b) => Number(a[0]) - Number(b[0]));
      const enumListHtml =
        enumEntries.length > 0
          ? enumEntries
              .map(([k, v]) => `<div class="${dec && String(raw) === String(k) ? "bf-val-active" : ""}">${k}: ${escapeHtml(v)}</div>`)
              .join("")
          : `<span style="color:var(--text-muted)">No VAL_ enum table defined</span>`;

      const rawHex = dec ? `0x${(raw >>> 0).toString(16).toUpperCase()}` : "--";
      const pillText = dec ? (lbl ? `${raw} · ${lbl}` : `${val}${g.sigDef.unit ? " " + g.sigDef.unit : ""} (${rawHex})`) : "--";

      card.querySelector("[data-bf-sub]").textContent = `${hex} · ${g.sigDef.start}|${g.sigDef.length} · raw=${dec ? raw : "--"} (${rawHex})`;
      card.querySelector("[data-bf-pill]").textContent = pillText;
      card.querySelector("[data-bf-bits]").innerHTML = bitCells.join("");
      card.querySelector("[data-bf-vals]").innerHTML = enumListHtml;
    } else {
      card.querySelector("[data-arc-sub]").textContent = `${hex}${lbl ? ` · ${lbl}` : ""}`;
      card.querySelector("[data-arc-svg]").innerHTML = createGaugeSvg(val, g.min, g.max, g.color, g.sigDef.unit);
    }
  }
}

// ---------------------------------------------------------------------------
// Left Sidebar
// ---------------------------------------------------------------------------

function renderSidebar() {
  if (!state.trace && state.dbc.size === 0) return;
  const search = state.sidebarSearch.toLowerCase();
  const idSet = new Set(state.trace ? state.trace.byId.keys() : []);
  for (const cid of state.dbc.keys()) idSet.add(cid);
  const ids = Array.from(idSet).sort((a, b) => a - b);

  const chartKeys = new Set(state.chartSignals.map((s) => s.key));
  const arcKeys = new Set(state.gauges.filter((g) => g.viewMode === "arc").map((g) => `${g.canId}:${g.sigDef.name}`));
  const bitKeys = new Set(state.gauges.filter((g) => g.viewMode === "bitfield").map((g) => `${g.canId}:${g.sigDef.name}`));

  const htmlParts = [];
  for (const cid of ids) {
    const msg = state.dbc.get(cid);
    const prof = state.profiles.get(cid);
    const isMapped = Boolean(msg);
    const hex = `0x${cid.toString(16).toUpperCase().padStart(3, "0")}`;

    if (state.sidebarFilter === "mapped" && !isMapped) continue;
    if (state.sidebarFilter === "unknown" && isMapped) continue;
    if (state.sidebarFilter === "varying" && (!prof || prof.nonE2eVary.length === 0)) continue;

    const msgName = msg ? msg.name : "Unmapped";
    const matchingSigs = msg
      ? msg.signals.filter((s) => !search || s.name.toLowerCase().includes(search) || hex.toLowerCase().includes(search) || msgName.toLowerCase().includes(search))
      : [];

    if (search) {
      const idMatch = hex.toLowerCase().includes(search) || String(cid).includes(search) || msgName.toLowerCase().includes(search);
      if (!idMatch && matchingSigs.length === 0) continue;
    }

    const expanded = state.expandedIds.has(cid) || (search.length > 0 && matchingSigs.length > 0);
    const sigRows =
      expanded && msg
        ? (search ? matchingSigs : msg.signals)
            .map((s) => {
              const key = `${cid}:${s.name}`;
              const flist = state.trace?.byId.get(cid);
              const fr = flist ? findLatestFrameUpTo(flist, state.simTime) || flist[0] : null;
              const decoded = fr ? extractSignal(fr.data, s) : null;
              const lbl = decoded && msg.values?.[s.name]?.[decoded.raw] ? ` [${msg.values[s.name][decoded.raw]}]` : "";
              const valStr = decoded ? `${decoded.phys} ${s.unit}${lbl}` : s.unit;
              return `
              <div class="sig-row">
                <div class="sig-info">
                  <div class="sig-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</div>
                  <div class="sig-val">${escapeHtml(valStr)}</div>
                </div>
                <div class="sig-actions">
                  <button class="icon-btn ${chartKeys.has(key) ? "on-chart" : ""}" data-add-chart="${cid}" data-sig="${escapeHtml(s.name)}" title="Toggle this signal on the time-series Chart">+Graph</button>
                  <button class="icon-btn ${arcKeys.has(key) ? "on-gauge" : ""}" data-add-gauge="${cid}" data-sig="${escapeHtml(s.name)}" title="Toggle radial Arc Gauge for this signal">+Gauge</button>
                  <button class="icon-btn ${bitKeys.has(key) ? "on-bits" : ""}" data-add-bits="${cid}" data-sig="${escapeHtml(s.name)}" title="Toggle Bitfield &amp; Enum card for this signal">+Bits</button>
                </div>
              </div>`;
            })
            .join("")
        : "";

    const fdTag = prof?.hasFd ? `<span class="badge badge-fd">FD</span>` : "";

    htmlParts.push(`
      <div class="msg-group">
        <div class="msg-header" data-toggle-id="${cid}">
          <div class="msg-title">
            <span class="id-badge ${isMapped ? "mapped" : "unknown"}">${hex}</span>
            ${fdTag}
            <span class="msg-name" title="${escapeHtml(msgName)}">${escapeHtml(msgName)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:4px;">
            <button class="icon-btn" data-inspect-id="${cid}" title="Edit in DBC Editor">Edit</button>
            <span class="msg-meta">${prof ? prof.hz.toFixed(1) + "Hz" : "DBC"}</span>
          </div>
        </div>
        ${expanded && sigRows ? `<div class="sig-list">${sigRows}</div>` : ""}
      </div>
    `);
  }

  el.sidebarList.innerHTML = htmlParts.join("") || `<div style="padding:12px;color:var(--text-muted);">No matching CAN IDs</div>`;

  el.sidebarList.querySelectorAll("[data-toggle-id]").forEach((hdr) => {
    hdr.addEventListener("click", (e) => {
      if (e.target.closest("[data-inspect-id]")) return;
      const cid = Number(hdr.dataset.toggleId);
      if (state.expandedIds.has(cid)) state.expandedIds.delete(cid);
      else state.expandedIds.add(cid);
      renderSidebar();
    });
  });

  el.sidebarList.querySelectorAll("[data-inspect-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      loadIdIntoEditor(Number(btn.dataset.inspectId));
      switchTab("discovery");
      renderDiscoveryTable();
      renderEditorAll();
    });
  });

  el.sidebarList.querySelectorAll("[data-add-chart]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = Number(btn.dataset.addChart);
      const s = state.dbc.get(cid)?.signals.find((x) => x.name === btn.dataset.sig);
      if (!s) return;
      const key = `${cid}:${s.name}`;
      if (state.chartSignals.some((x) => x.key === key)) removeSignalFromChart(key);
      else addSignalToChart(cid, s);
    });
  });

  el.sidebarList.querySelectorAll("[data-add-gauge]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = Number(btn.dataset.addGauge);
      const s = state.dbc.get(cid)?.signals.find((x) => x.name === btn.dataset.sig);
      if (!s) return;
      const key = `${cid}:${s.name}:arc`;
      if (state.gauges.some((x) => x.key === key)) removeGauge(key);
      else addSignalToGauge(cid, s, null, null, true, "arc");
    });
  });

  el.sidebarList.querySelectorAll("[data-add-bits]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = Number(btn.dataset.addBits);
      const s = state.dbc.get(cid)?.signals.find((x) => x.name === btn.dataset.sig);
      if (!s) return;
      const key = `${cid}:${s.name}:bitfield`;
      if (state.gauges.some((x) => x.key === key)) removeGauge(key);
      else addSignalToGauge(cid, s, null, null, true, "bitfield");
    });
  });
}

// ---------------------------------------------------------------------------
// Full-Fledged DBC Editor & ID Inspector
// ---------------------------------------------------------------------------

function renderDiscoveryTable() {
  const filter = el.discFilter.value;
  const search = el.discSearch.value.toLowerCase();

  const idSet = new Set(state.trace ? state.trace.byId.keys() : []);
  for (const cid of state.dbc.keys()) idSet.add(cid);
  const ids = Array.from(idSet).sort((a, b) => a - b);

  const rows = [];
  for (const cid of ids) {
    const prof = state.profiles.get(cid);
    const msg = state.dbc.get(cid);
    const isMapped = Boolean(msg);

    if (filter === "mapped" && !isMapped) continue;
    if (filter === "unmapped" && isMapped) continue;
    if (filter === "varying_data" && (!prof || prof.nonE2eVary.length === 0)) continue;
    if (filter === "e2e" && !prof?.e2e?.detected) continue;
    if (filter === "nonzero" && (!prof || prof.allZero)) continue;

    const hex = `0x${cid.toString(16).toUpperCase().padStart(3, "0")}`;
    const msgName = msg ? msg.name : "-";
    const hexPayload = prof ? formatHex(prof.firstData) : "";
    if (
      search &&
      !hex.toLowerCase().includes(search) &&
      !msgName.toLowerCase().includes(search) &&
      !(prof?.ascii || "").toLowerCase().includes(search) &&
      !hexPayload.toLowerCase().includes(search)
    ) {
      continue;
    }

    let byteHtml = `<span style="color:var(--text-muted)">No trace frames</span>`;
    if (prof) {
      const displayBytes = Array.from(prof.firstData).slice(0, 10);
      byteHtml =
        displayBytes
          .map((b, idx) => {
            const hx = b.toString(16).padStart(2, "0");
            let cls = "b-static";
            if (prof.e2e?.crcByte === idx) cls = "b-crc";
            else if (prof.e2e?.counters?.some((c) => c.byteIdx === idx) && !prof.nonE2eVary.includes(idx)) cls = "b-ctr";
            else if (prof.varyBytes.includes(idx)) cls = "b-vary";
            else if (b === 0) cls = "b-zero";
            return `<span class="byte-pill ${cls}">${hx}</span>`;
          })
          .join("") + (prof.firstData.length > 10 ? `<span style="color:var(--text-muted)"> +${prof.firstData.length - 10}B</span>` : "");
    }

    const badges = [];
    if (prof?.hasFd || (msg && msg.dlc > 8)) badges.push(`<span class="badge badge-fd">FD</span>`);
    if (msg) badges.push(`<span class="badge badge-ok">${msg.signals.length} sigs</span>`);
    if (prof?.e2e?.detected) badges.push(`<span class="badge badge-info">E2E</span>`);
    else if (prof?.e2e?.counters?.length) badges.push(`<span class="badge badge-warn">CTR</span>`);

    rows.push(`
      <tr class="${state.selectedDiscId === cid ? "selected" : ""}" data-disc-id="${cid}">
        <td>${hex}</td>
        <td style="font-family:var(--sans);max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(msgName)}</td>
        <td>${prof ? prof.hz.toFixed(1) : "-"}</td>
        <td>${prof ? prof.dlc : msg?.dlc || 8}</td>
        <td>${byteHtml}</td>
        <td>${badges.join(" ") || `<span style="color:var(--text-muted)">Static</span>`}</td>
      </tr>
    `);
  }

  el.discTableBody.innerHTML = rows.join("");
  el.discTableBody.querySelectorAll("tr[data-disc-id]").forEach((tr) => {
    tr.addEventListener("click", () => {
      loadIdIntoEditor(Number(tr.dataset.discId));
      renderDiscoveryTable();
      renderEditorAll();
    });
  });
}

function loadIdIntoEditor(cid) {
  state.selectedDiscId = cid;
  state.bitAnchor = null;
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  const msg = state.dbc.get(cid);
  const prof = state.profiles.get(cid);
  const dlc = prof?.dlc ?? msg?.dlc ?? 8;

  el.edMsgName.value = msg?.name || `XCB_${hex}_Msg`;
  el.edMsgDlc.value = String(dlc);
  el.edMsgTx.value = msg?.txNode || "MMI";
  el.edMsgComment.value = msg?.comment || "";

  // Populate byte selector for Byte -> 1-bit Flags
  el.splitByteIdx.innerHTML = Array.from({ length: Math.max(1, dlc) }, (_, i) => `<option value="${i}">Byte ${i}</option>`).join("");

  if (msg && msg.signals.length > 0) {
    loadSignalIntoEditor(msg.signals[0], msg);
  } else {
    loadNewSignalDefaults(cid);
  }
}

function loadSignalIntoEditor(sig, msg) {
  state.editingSigName = sig.name;
  el.pgName.value = sig.name;
  el.pgStart.value = String(sig.start);
  el.pgLen.value = String(sig.length);
  el.pgEndian.value = sig.endian || "big";
  el.pgSigned.value = sig.signed ? "true" : "false";
  el.pgScale.value = String(sig.scale ?? 1);
  el.pgOffset.value = String(sig.offset ?? 0);
  el.pgUnit.value = sig.unit || "";
  el.pgMin.value = String(sig.min ?? 0);
  el.pgMax.value = String(sig.max ?? 255);
  el.pgRx.value = sig.receivers || "MMI";
  el.pgSigComment.value = sig.comment || msg?.signalComments?.[sig.name] || "";
  state.editingValMap = { ...(msg?.values?.[sig.name] || {}) };
}

function loadNewSignalDefaults(cid) {
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  const count = (state.dbc.get(cid)?.signals.length || 0) + 1;
  state.editingSigName = null;
  el.pgName.value = `Sig_${hex}_${count}`;
  el.pgStart.value = "7";
  el.pgLen.value = "8";
  el.pgEndian.value = "big";
  el.pgSigned.value = "false";
  el.pgScale.value = "1";
  el.pgOffset.value = "0";
  el.pgUnit.value = "";
  el.pgMin.value = "0";
  el.pgMax.value = "255";
  el.pgRx.value = "MMI";
  el.pgSigComment.value = "";
  state.editingValMap = {};
}

function readPlaygroundSignal() {
  return {
    name: (el.pgName.value || "ExpSignal").replace(/\s+/g, "_"),
    start: Math.max(0, Math.min(511, Number(el.pgStart.value) || 0)),
    length: Math.max(1, Math.min(53, Number(el.pgLen.value) || 8)),
    endian: el.pgEndian.value === "little" ? "little" : "big",
    signed: el.pgSigned.value === "true",
    scale: Number(el.pgScale.value) || 1,
    offset: Number(el.pgOffset.value) || 0,
    min: Number(el.pgMin.value) || 0,
    max: Number(el.pgMax.value) || 0,
    unit: el.pgUnit.value || "",
    receivers: (el.pgRx.value || "Vector__XXX").trim() || "Vector__XXX",
    comment: el.pgSigComment.value.trim(),
  };
}

function renderValTableEditor() {
  const entries = Object.entries(state.editingValMap).sort((a, b) => Number(a[0]) - Number(b[0]));
  if (entries.length === 0) {
    el.valTableRows.innerHTML = `<div style="font-size:10px;color:var(--text-muted);">No enum mappings defined.</div>`;
    return;
  }
  el.valTableRows.innerHTML = entries
    .map(
      ([k, v]) => `
      <div class="val-row">
        <input type="number" step="1" value="${k}" data-val-key-old="${k}" style="width:65px;font-family:var(--mono);" />
        <input type="text" value="${escapeHtml(v)}" data-val-label-for="${k}" style="flex:1;" placeholder="Enum label..." />
        <button class="icon-btn" data-del-val="${k}" title="Remove enum">&times;</button>
      </div>`
    )
    .join("");

  el.valTableRows.querySelectorAll("[data-val-key-old]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const oldK = inp.dataset.valKeyOld;
      const newK = String(parseInt(inp.value, 10));
      if (!Number.isFinite(Number(newK)) || newK === oldK) return;
      const label = state.editingValMap[oldK] || "";
      delete state.editingValMap[oldK];
      state.editingValMap[newK] = label;
      renderValTableEditor();
      renderEditorPreviewOnly();
    });
  });

  el.valTableRows.querySelectorAll("[data-val-label-for]").forEach((inp) => {
    inp.addEventListener("input", () => {
      state.editingValMap[inp.dataset.valLabelFor] = inp.value;
      renderEditorPreviewOnly();
    });
  });

  el.valTableRows.querySelectorAll("[data-del-val]").forEach((btn) => {
    btn.addEventListener("click", () => {
      delete state.editingValMap[btn.dataset.delVal];
      renderValTableEditor();
      renderEditorPreviewOnly();
    });
  });
}

function renderEditorAll() {
  renderValTableEditor();
  renderEditorPreviewOnly();
}

function renderEditorPreviewOnly() {
  if (state.selectedDiscId === null) return;
  const cid = state.selectedDiscId;
  const flist = state.trace?.byId.get(cid) || [];
  const prof = state.profiles.get(cid);
  const dbcMsg = state.dbc.get(cid);
  const dlc = prof?.dlc ?? dbcMsg?.dlc ?? Math.max(1, Number(el.edMsgDlc.value) || 8);

  const hex = `0x${cid.toString(16).toUpperCase().padStart(3, "0")}`;
  el.pgTitle.textContent = (dbcMsg ? `${hex} (${dbcMsg.name})` : `${hex} (Unmapped)`) + (prof?.hasFd || dlc > 8 ? " [CAN-FD]" : "");

  if (prof?.e2e?.detected) {
    el.pgE2eBadge.innerHTML = `<span class="badge badge-ok">${prof.e2e.algorithm} PASS (${prof.e2e.validCount}/${prof.e2e.totalCount})</span>`;
    const ctrText = prof.e2e.counters.map((c) => `Byte ${c.byteIdx} [${c.nibble}]`).join(", ") || "none";
    el.pgE2eDetail.textContent =
      `CRC Byte: ${prof.e2e.crcByte} | DataID XOR: 0x${prof.e2e.dataIdXor.toString(16).toUpperCase().padStart(2, "0")} | ` +
      `Alive Counter: ${ctrText} | Non-E2E Varying Bytes: [${prof.nonE2eVary.join(", ") || "none"}]`;
  } else if (prof?.e2e) {
    el.pgE2eBadge.innerHTML = `<span class="badge badge-warn">${prof.e2e.algorithm}</span>`;
    const ctrText = prof.e2e.counters.map((c) => `Byte ${c.byteIdx} [${c.nibble}]`).join(", ");
    el.pgE2eDetail.textContent = `Detected 4-bit counter at ${ctrText}. CRC polynomial differs from J1850/2F/07.`;
  } else if (prof) {
    el.pgE2eBadge.innerHTML = `<span class="badge badge-info">No E2E</span>`;
    el.pgE2eDetail.textContent = `DLC: ${dlc} bytes | Varying Bytes: [${prof.varyBytes.join(", ") || "none (constant)"}] | ${prof.count} frames (${prof.hz.toFixed(1)} Hz)`;
  } else {
    el.pgE2eBadge.innerHTML = `<span class="badge badge-info">DBC Only</span>`;
    el.pgE2eDetail.textContent = `No frames observed in current trace for ${hex}.`;
  }

  el.pgAscii.textContent = prof ? `ASCII: "${prof.ascii.slice(0, 22)}${prof.ascii.length > 22 ? "..." : ""}"` : "";

  // Render Multi-Signal List & compute bit ownership colors
  const bitOwners = new Map(); // dbcBit -> [{ name, color }]
  const chartKeys = new Set(state.chartSignals.map((s) => s.key));
  const edArcKeys = new Set(state.gauges.filter((g) => g.viewMode === "arc").map((g) => `${g.canId}:${g.sigDef.name}`));
  const edBitKeys = new Set(state.gauges.filter((g) => g.viewMode === "bitfield").map((g) => `${g.canId}:${g.sigDef.name}`));
  const latestFr = flist.length > 0 ? findLatestFrameUpTo(flist, state.simTime) || flist[flist.length - 1] : null;

  if (dbcMsg && dbcMsg.signals.length > 0) {
    el.msgSignalsList.innerHTML = dbcMsg.signals
      .map((s, idx) => {
        const color = PALETTE[idx % PALETTE.length];
        for (const bp of getSignalBitPositions(s, dlc)) {
          if (!bitOwners.has(bp)) bitOwners.set(bp, []);
          bitOwners.get(bp).push({ name: s.name, color });
        }
        const dec = latestFr ? extractSignal(latestFr.data, s) : null;
        const lbl = dec && dbcMsg.values?.[s.name]?.[dec.raw] ? ` [${dbcMsg.values[s.name][dec.raw]}]` : "";
        const valStr = dec ? `${dec.phys} ${s.unit}${lbl}` : s.unit;
        const key = `${cid}:${s.name}`;
        const isEditing = state.editingSigName === s.name;
        const endCh = s.endian === "big" ? "@0" : "@1";
        const sgnCh = s.signed ? "-" : "+";
        return `
          <div class="sig-editor-row ${isEditing ? "active" : ""}" data-select-sig="${escapeHtml(s.name)}">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;">
              <span class="sig-swatch" style="background:${color}"></span>
              <span style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.name)}</span>
              <span style="font-family:var(--mono);color:var(--text-dim);font-size:10px;">${s.start}|${s.length}${endCh}${sgnCh}</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <span style="font-family:var(--mono);color:var(--accent);font-size:10px;">${escapeHtml(valStr)}</span>
              <button class="icon-btn ${chartKeys.has(key) ? "on-chart" : ""}" data-ed-chart="${escapeHtml(s.name)}" title="Plot this signal on the time-series Chart">+G</button>
              <button class="icon-btn ${edArcKeys.has(key) ? "on-gauge" : ""}" data-ed-gauge="${escapeHtml(s.name)}" title="Toggle radial Arc Gauge">+Arc</button>
              <button class="icon-btn ${edBitKeys.has(key) ? "on-bits" : ""}" data-ed-bits="${escapeHtml(s.name)}" title="Toggle Bitfield &amp; Enum View in Gauges section">+Bits</button>
              <button class="icon-btn" data-ed-del="${escapeHtml(s.name)}" style="color:var(--red);" title="Delete this signal from the DBC frame">&times;</button>
            </div>
          </div>`;
      })
      .join("");

    el.msgSignalsList.querySelectorAll("[data-select-sig]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const s = dbcMsg.signals.find((x) => x.name === row.dataset.selectSig);
        if (s) {
          loadSignalIntoEditor(s, dbcMsg);
          renderEditorAll();
        }
      });
    });
    el.msgSignalsList.querySelectorAll("[data-ed-chart]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = dbcMsg.signals.find((x) => x.name === btn.dataset.edChart);
        if (s) addSignalToChart(cid, s);
      });
    });
    el.msgSignalsList.querySelectorAll("[data-ed-gauge]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = dbcMsg.signals.find((x) => x.name === btn.dataset.edGauge);
        if (!s) return;
        const key = `${cid}:${s.name}:arc`;
        if (state.gauges.some((x) => x.key === key)) removeGauge(key);
        else addSignalToGauge(cid, s, null, null, true, "arc");
      });
    });
    el.msgSignalsList.querySelectorAll("[data-ed-bits]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = dbcMsg.signals.find((x) => x.name === btn.dataset.edBits);
        if (!s) return;
        const key = `${cid}:${s.name}:bitfield`;
        if (state.gauges.some((x) => x.key === key)) removeGauge(key);
        else addSignalToGauge(cid, s, null, null, true, "bitfield");
      });
    });
    el.msgSignalsList.querySelectorAll("[data-ed-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        deleteSignalFromMessage(cid, btn.dataset.edDel);
      });
    });
  } else {
    el.msgSignalsList.innerHTML = `<div style="padding:8px;font-size:11px;color:var(--text-muted);">No signals defined for this CAN ID yet. Click bits below or "+ New Signal" / "Byte -> 1b Flags" to add signals.</div>`;
  }

  // Active edited signal bits & overlap detection
  const sig = readPlaygroundSignal();
  const activeBits = new Set(getSignalBitPositions(sig, dlc));
  const overlapping = new Set();
  for (const bp of activeBits) {
    const owners = bitOwners.get(bp) || [];
    for (const o of owners) {
      if (o.name !== state.editingSigName) overlapping.add(o.name);
    }
  }
  if (overlapping.size > 0) {
    el.pgOverlapWarn.style.display = "block";
    el.pgOverlapWarn.textContent = `Overlap warning: bits intersect existing signal(s): ${Array.from(overlapping).join(", ")}`;
  } else {
    el.pgOverlapWarn.style.display = "none";
  }

  // Render Bit Matrix
  let matrixHtml = "";
  for (let bi = 0; bi < dlc; bi++) {
    const bVal = latestFr && bi < latestFr.data.length ? latestFr.data[bi] : 0;
    const bHex = bVal.toString(16).padStart(2, "0").toUpperCase();
    const isCrcByte = prof?.e2e?.crcByte === bi;
    let cells = "";
    for (let bit = 7; bit >= 0; bit--) {
      const dbcBit = bi * 8 + bit;
      const st = prof?.bitStats?.[bi]?.[bit] ?? ((bVal >> bit) & 1 ? "1" : "0");
      const isCtr = prof?.e2e?.counters?.some(
        (c) => c.byteIdx === bi && ((c.nibble === "hi" && bit >= 4) || (c.nibble === "lo" && bit < 4))
      );
      const owners = bitOwners.get(dbcBit) || [];
      const ownerStyle = owners.length > 0 && !activeBits.has(dbcBit) ? `box-shadow: inset 0 -3px 0 ${owners[0].color};` : "";
      const ownerTip = owners.length > 0 ? ` | Owned by: ${owners.map((o) => o.name).join(", ")}` : "";
      const cls = [
        "bit-cell",
        `val-${st}`,
        isCrcByte ? "is-crc" : "",
        isCtr ? "is-ctr" : "",
        activeBits.has(dbcBit) ? "in-selection" : "",
      ].join(" ");
      cells += `<div class="${cls}" style="${ownerStyle}" data-dbc-bit="${dbcBit}" title="B${bi}.b${bit} (DBC ${dbcBit})${escapeHtml(ownerTip)}">${st === "T" ? "~" : st}<span style="font-size:8px;opacity:0.55;display:block">${dbcBit}</span></div>`;
    }
    matrixHtml += `
      <div class="bit-row">
        <div class="bit-row-lbl">B${bi} (${bHex})</div>
        ${cells}
        <div class="bit-row-lbl" style="text-align:right">${prof?.varyBytes.includes(bi) ? "VARY" : "CONST"}</div>
      </div>`;
  }
  el.bitMatrix.innerHTML = matrixHtml;

  el.bitMatrix.querySelectorAll("[data-dbc-bit]").forEach((cell) => {
    cell.addEventListener("click", (e) => {
      const clickedBit = Number(cell.dataset.dbcBit);
      if (e.altKey) {
        addOneBitFlagSignal(cid, clickedBit);
        return;
      }
      if (e.shiftKey && state.bitAnchor !== null) {
        const endian = el.pgEndian.value;
        if (endian === "big") {
          const walk = (startBit, targetBit) => {
            let bp = startBit;
            for (let len = 1; len <= 53; len++) {
              if (bp === targetBit) return len;
              const byteIdx = Math.floor(bp / 8);
              const bitIdx = bp % 8;
              bp = bitIdx === 0 ? (byteIdx + 1) * 8 + 7 : bp - 1;
            }
            return null;
          };
          const l1 = walk(state.bitAnchor, clickedBit);
          const l2 = walk(clickedBit, state.bitAnchor);
          if (l1 !== null) {
            el.pgStart.value = String(state.bitAnchor);
            el.pgLen.value = String(l1);
          } else if (l2 !== null) {
            el.pgStart.value = String(clickedBit);
            el.pgLen.value = String(l2);
          }
        } else {
          const lo = Math.min(state.bitAnchor, clickedBit);
          const hi = Math.max(state.bitAnchor, clickedBit);
          el.pgStart.value = String(lo);
          el.pgLen.value = String(Math.min(53, hi - lo + 1));
        }
      } else {
        state.bitAnchor = clickedBit;
        el.pgStart.value = String(clickedBit);
        el.splitByteIdx.value = String(Math.floor(clickedBit / 8));
      }
      renderEditorPreviewOnly();
    });
  });

  // Binary Bitfield Breakdown Strip (for <=16-bit signals)
  if (sig.length <= 16) {
    el.pgBitStripWrap.style.display = "block";
    const rawLatest = latestFr ? extractSignal(latestFr.data, sig).raw : 0;
    const chips = [];
    for (let b = sig.length - 1; b >= 0; b--) {
      const bitVal = (rawLatest >> b) & 1;
      chips.push(`<span class="bit-chip ${bitVal ? "on" : ""}">b${b}:${bitVal}</span>`);
    }
    el.pgBitStrip.innerHTML = chips.join("");
  } else {
    el.pgBitStripWrap.style.display = "none";
  }

  // Signal Stats & Sparkline
  if (flist.length > 0) {
    const points = [];
    const uniq = new Set();
    let mn = Infinity;
    let mx = -Infinity;
    let sum = 0;
    for (const fr of flist) {
      const { phys } = extractSignal(fr.data, sig);
      points.push({ t: fr.t, v: phys });
      uniq.add(phys);
      if (phys < mn) mn = phys;
      if (phys > mx) mx = phys;
      sum += phys;
    }
    const mean = sum / points.length;
    const firstRaw = extractSignal(flist[0].data, sig).raw;
    const lastRaw = extractSignal(flist[flist.length - 1].data, sig).raw;
    const valLbl = state.editingValMap[String(lastRaw)] ? ` [${state.editingValMap[String(lastRaw)]}]` : "";

    el.pgStats.textContent =
      `First: ${points[0].v} (0x${(firstRaw >>> 0).toString(16)}) | ` +
      `Last: ${points[points.length - 1].v}${valLbl} | Min: ${mn} | Max: ${mx} | Mean: ${mean.toFixed(3)} | Uniq: ${uniq.size}`;
    drawSparkline(el.pgSparkline, points, "#38bdf8");
  } else {
    el.pgStats.textContent = "No frames in trace for live preview.";
    drawSparkline(el.pgSparkline, [], "#38bdf8");
  }

  // Full Message DBC Preview (including current unsaved edits!)
  const previewMsg = buildMergedPreviewMessage(cid, dbcMsg, sig, dlc);
  el.pgDbcSnippet.textContent = serializeMessageDBC(previewMsg);
}

function buildMergedPreviewMessage(cid, existingMsg, editedSig, fallbackDlc) {
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  const msg = {
    canId: cid,
    name: (el.edMsgName.value || existingMsg?.name || `XCB_${hex}_Msg`).replace(/\s+/g, "_"),
    dlc: Math.max(0, Math.min(64, Number(el.edMsgDlc.value) || fallbackDlc || 8)),
    txNode: (el.edMsgTx.value || existingMsg?.txNode || "Vector__XXX").replace(/\s+/g, "_"),
    comment: el.edMsgComment.value.trim(),
    signals: existingMsg ? existingMsg.signals.map((s) => ({ ...s })) : [],
    signalComments: { ...(existingMsg?.signalComments || {}) },
    values: JSON.parse(JSON.stringify(existingMsg?.values || {})),
  };

  if (state.editingSigName) {
    const idx = msg.signals.findIndex((s) => s.name === state.editingSigName);
    if (idx >= 0) {
      if (state.editingSigName !== editedSig.name) delete msg.values[state.editingSigName];
      msg.signals[idx] = editedSig;
    } else {
      msg.signals.push(editedSig);
    }
  } else if (!msg.signals.some((s) => s.name === editedSig.name)) {
    msg.signals.push(editedSig);
  }
  if (Object.keys(state.editingValMap).length > 0) {
    msg.values[editedSig.name] = { ...state.editingValMap };
  } else {
    delete msg.values[editedSig.name];
  }
  return msg;
}

function ensureDbcMessage(cid) {
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  if (!state.dbc.has(cid)) {
    state.dbc.set(cid, {
      canId: cid,
      name: (el.edMsgName.value || `XCB_${hex}_Msg`).replace(/\s+/g, "_"),
      dlc: Math.max(0, Math.min(64, Number(el.edMsgDlc.value) || state.profiles.get(cid)?.dlc || 8)),
      txNode: (el.edMsgTx.value || "Vector__XXX").replace(/\s+/g, "_"),
      signals: [],
      comment: el.edMsgComment.value.trim(),
      signalComments: {},
      values: {},
    });
  }
  return state.dbc.get(cid);
}

function saveCurrentMessageHeader() {
  if (state.selectedDiscId === null) return;
  const cid = state.selectedDiscId;
  const msg = ensureDbcMessage(cid);
  msg.name = (el.edMsgName.value || msg.name).replace(/\s+/g, "_");
  msg.dlc = Math.max(0, Math.min(64, Number(el.edMsgDlc.value) || 8));
  msg.txNode = (el.edMsgTx.value || "Vector__XXX").replace(/\s+/g, "_");
  msg.comment = el.edMsgComment.value.trim();
  refreshAllAfterLoad();
}

function saveCurrentSignalToDbc() {
  if (state.selectedDiscId === null) return;
  const cid = state.selectedDiscId;
  const msg = ensureDbcMessage(cid);
  msg.name = (el.edMsgName.value || msg.name).replace(/\s+/g, "_");
  msg.dlc = Math.max(0, Math.min(64, Number(el.edMsgDlc.value) || msg.dlc || 8));
  msg.txNode = (el.edMsgTx.value || msg.txNode || "Vector__XXX").replace(/\s+/g, "_");
  msg.comment = el.edMsgComment.value.trim();

  const sig = readPlaygroundSignal();
  if (state.editingSigName) {
    const idx = msg.signals.findIndex((s) => s.name === state.editingSigName);
    if (idx >= 0) {
      if (state.editingSigName !== sig.name) {
        delete msg.values[state.editingSigName];
        delete msg.signalComments[state.editingSigName];
      }
      msg.signals[idx] = sig;
    } else {
      msg.signals.push(sig);
    }
  } else {
    const dupIdx = msg.signals.findIndex((s) => s.name === sig.name);
    if (dupIdx >= 0) msg.signals[dupIdx] = sig;
    else msg.signals.push(sig);
  }

  if (sig.comment) msg.signalComments[sig.name] = sig.comment;
  else delete msg.signalComments[sig.name];

  if (Object.keys(state.editingValMap).length > 0) msg.values[sig.name] = { ...state.editingValMap };
  else delete msg.values[sig.name];

  state.editingSigName = sig.name;
  refreshAllAfterLoad();
}

function addOneBitFlagSignal(cid, dbcBit) {
  const msg = ensureDbcMessage(cid);
  const bi = Math.floor(dbcBit / 8);
  const bitInByte = dbcBit % 8;
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  const sigName = `Flag_${hex}_B${bi}_b${bitInByte}`;
  const sig = {
    name: sigName,
    start: dbcBit,
    length: 1,
    endian: "big",
    signed: false,
    scale: 1,
    offset: 0,
    min: 0,
    max: 1,
    unit: "",
    receivers: el.pgRx.value || "MMI",
    comment: `1-bit binary flag at Byte ${bi} bit ${bitInByte}`,
  };
  const idx = msg.signals.findIndex((s) => s.name === sigName);
  if (idx >= 0) msg.signals[idx] = sig;
  else msg.signals.push(sig);
  msg.values[sigName] = { 0: "Off", 1: "On" };
  loadSignalIntoEditor(sig, msg);
  refreshAllAfterLoad();
}

function splitByteIntoOneBitFlags(cid, byteIdx) {
  const msg = ensureDbcMessage(cid);
  const hex = cid.toString(16).toUpperCase().padStart(3, "0");
  for (let bit = 7; bit >= 0; bit--) {
    const dbcBit = byteIdx * 8 + bit;
    const sigName = `Flag_${hex}_B${byteIdx}_b${bit}`;
    if (msg.signals.some((s) => s.start === dbcBit && s.length === 1)) continue;
    msg.signals.push({
      name: sigName,
      start: dbcBit,
      length: 1,
      endian: "big",
      signed: false,
      scale: 1,
      offset: 0,
      min: 0,
      max: 1,
      unit: "",
      receivers: el.pgRx.value || "MMI",
      comment: `1-bit binary flag at Byte ${byteIdx} bit ${bit}`,
    });
    msg.values[sigName] = { 0: "Off", 1: "On" };
  }
  loadSignalIntoEditor(msg.signals[msg.signals.length - 1], msg);
  refreshAllAfterLoad();
}

function deleteSignalFromMessage(cid, sigName) {
  const msg = state.dbc.get(cid);
  if (!msg) return;
  msg.signals = msg.signals.filter((s) => s.name !== sigName);
  delete msg.values[sigName];
  delete msg.signalComments[sigName];
  if (state.editingSigName === sigName) {
    if (msg.signals.length > 0) loadSignalIntoEditor(msg.signals[0], msg);
    else loadNewSignalDefaults(cid);
  }
  refreshAllAfterLoad();
}

// ---------------------------------------------------------------------------
// Configurable Battery Cell Map, Layouts & Hardware Replay
// ---------------------------------------------------------------------------

function readBatteryConfigFromUI() {
  const startRaw = (el.batSeqStartId.value || "0x5F7").trim();
  const seqStartId = startRaw.toLowerCase().startsWith("0x") ? parseInt(startRaw, 16) : parseInt(startRaw, 10);
  state.batteryConfig = {
    sourceMode: el.batSourceMode.value || "dbc_pattern",
    cellCount: Math.max(1, Math.min(256, Number(el.batCellCount.value) || 96)),
    dbcPattern: el.batDbcPattern.value || "Cell_",
    packCurrentSignal: (el.batPackCurrentSignal.value || "HV_Current_Cand").trim(),
    resistanceMinCurrent: Number.isFinite(Number(el.batResistanceMinCurrent.value)) ? Math.max(0, Number(el.batResistanceMinCurrent.value)) : 10,
    resistanceMinDelta: Number.isFinite(Number(el.batResistanceMinDelta.value)) ? Math.max(0.1, Number(el.batResistanceMinDelta.value)) : 2,
    seqStartId: Number.isFinite(seqStartId) ? seqStartId : 0x5f7,
    seqPerFrame: Math.max(1, Math.min(32, Number(el.batSeqPerFrame.value) || 5)),
    seqBits: Math.max(8, Math.min(16, Number(el.batSeqBits.value) || 12)),
    seqScale: Number(el.batSeqScale.value) || 0.001,
    seqOffset: Number(el.batSeqOffset.value) || 0,
  };
}

function applyBatteryConfigToUI(cfg) {
  if (!cfg) return;
  state.batteryConfig = { ...state.batteryConfig, ...cfg };
  el.batSourceMode.value = state.batteryConfig.sourceMode;
  el.batCellCount.value = String(state.batteryConfig.cellCount);
  el.batDbcPattern.value = state.batteryConfig.dbcPattern;
  el.batPackCurrentSignal.value = state.batteryConfig.packCurrentSignal || "HV_Current_Cand";
  el.batResistanceMinCurrent.value = String(state.batteryConfig.resistanceMinCurrent ?? 10);
  el.batResistanceMinDelta.value = String(state.batteryConfig.resistanceMinDelta ?? 2);
  el.batSeqStartId.value = `0x${state.batteryConfig.seqStartId.toString(16).toUpperCase()}`;
  el.batSeqPerFrame.value = String(state.batteryConfig.seqPerFrame);
  el.batSeqBits.value = String(state.batteryConfig.seqBits);
  el.batSeqScale.value = String(state.batteryConfig.seqScale);
  el.batSeqOffset.value = String(state.batteryConfig.seqOffset);
  resetCellResistanceResult();
}

function resetCellResistanceResult() {
  state.cellResistances.clear();
  state.cellResistanceCalculated = false;
  if (el.cellResistanceResult) el.cellResistanceResult.textContent = "Cell resistance: -- mΩ";
}

function findDbcSignalByName(name) {
  const wanted = String(name || "").trim().toLowerCase();
  if (!wanted || !state.dbc) return null;
  for (const [canId, msg] of state.dbc) {
    for (const sig of msg.signals) {
      if (sig.name.toLowerCase() === wanted) return { canId, sig };
    }
  }
  return null;
}

function buildCellVoltageSeries(cfg) {
  const targetCount = Math.max(1, Math.min(256, Number(cfg.cellCount) || 96));
  const cells = [];
  const getCell = (idx, label, cid) => {
    if (!cells[idx]) cells[idx] = { idx: idx + 1, label: label || `Cell ${idx + 1}`, cid, points: [] };
    return cells[idx];
  };
  const pushPoint = (cell, t, v) => {
    if (Number.isFinite(v)) cell.points.push({ t, v });
  };

  if (cfg.sourceMode === "dbc_pattern" && state.dbc.size > 0) {
    let rx = null;
    try {
      rx = new RegExp(cfg.dbcPattern, "i");
    } catch {
      rx = null;
    }
    const matched = [];
    for (const [canId, msg] of state.dbc) {
      for (const sig of msg.signals) {
        const hit = rx ? rx.test(sig.name) : sig.name.toLowerCase().includes(String(cfg.dbcPattern || "").toLowerCase());
        if (!hit) continue;
        const numM = /(\d+)/.exec(sig.name);
        matched.push({ canId, sig, num: numM ? Number(numM[1]) : 9999 });
      }
    }
    matched.sort((a, b) => a.num - b.num || a.sig.name.localeCompare(b.sig.name));
    for (const item of matched.slice(0, targetCount)) {
      const cell = getCell(cells.length, item.sig.name, item.canId);
      for (const fr of state.trace.byId.get(item.canId) || []) {
        const { phys } = extractSignal(fr.data, item.sig);
        pushPoint(cell, fr.t, phys);
      }
    }
  } else if (cfg.sourceMode === "sequential") {
    const numFrames = Math.ceil(targetCount / cfg.seqPerFrame);
    for (let fIdx = 0; fIdx < numFrames; fIdx++) {
      const cid = cfg.seqStartId + fIdx;
      for (const fr of state.trace.byId.get(cid) || []) {
        for (let c = 0; c < cfg.seqPerFrame; c++) {
          const cellIndex = fIdx * cfg.seqPerFrame + c;
          if (cellIndex >= targetCount) break;
          const bitOffset = c * cfg.seqBits;
          const byteIdx = Math.floor(bitOffset / 8);
          const bitInByte = 7 - (bitOffset % 8);
          const startBit = byteIdx * 8 + bitInByte;
          if (byteIdx >= fr.data.length) break;
          const { phys } = extractSignal(fr.data, {
            start: startBit,
            length: cfg.seqBits,
            endian: "big",
            signed: false,
            scale: cfg.seqScale,
            offset: cfg.seqOffset,
          });
          pushPoint(getCell(cellIndex, `Cell ${cellIndex + 1}`, cid), fr.t, phys);
        }
      }
    }
  } else {
    for (const cid of CELL_FRAME_IDS) {
      const baseIndex = cells.length;
      const count = cid === 0x5e0 ? 1 : 5;
      for (const fr of state.trace.byId.get(cid) || []) {
        const hex = Array.from(fr.data).map((b) => b.toString(16).padStart(2, "0")).join("");
        for (let i = 0; i < count; i++) {
          const cellIndex = baseIndex + i;
          if (cellIndex >= targetCount) break;
          const sub = hex.slice(i * 3, i * 3 + 3);
          if (sub.length !== 3) continue;
          const v = Math.round((parseInt(sub, 16) * 0.001 + 2.0) * 1000) / 1000;
          pushPoint(getCell(cellIndex, `Cell ${cellIndex + 1}`, cid), fr.t, v);
        }
      }
    }
  }
  // Pad by array index because getCell can fill gaps in sequential mode.
  return cells.filter(Boolean).slice(0, targetCount);
}

async function calculateCellResistance() {
  if (!el.btnCalcCellResistance) return;
  const button = el.btnCalcCellResistance;
  if (!state.trace) {
    if (el.cellResistanceResult) el.cellResistanceResult.textContent = "Cell resistance: no trace loaded";
    return;
  }
  button.disabled = true;
  const oldLabel = button.textContent;
  button.textContent = "Calculating...";
  if (el.cellResistanceResult) el.cellResistanceResult.textContent = "Cell resistance: calculating...";
  state.cellResistances.clear();
  state.cellResistanceCalculated = false;
  renderBatteryMap();
  await new Promise((resolve) => setTimeout(resolve, 20));
  try {
    readBatteryConfigFromUI();
    const cfg = state.batteryConfig;
    const currentSignal = findDbcSignalByName(cfg.packCurrentSignal);
    if (!currentSignal) throw new Error(`Pack current signal not found: ${cfg.packCurrentSignal || "(empty)"}`);
    const currentFrames = state.trace.byId.get(currentSignal.canId) || [];
    if (!currentFrames.length) throw new Error(`No frames for pack current signal ${cfg.packCurrentSignal}`);
    const currentTimes = [];
    const currentValues = [];
    for (const fr of currentFrames) {
      const { phys } = extractSignal(fr.data, currentSignal.sig);
      if (!Number.isFinite(phys)) continue;
      currentTimes.push(fr.t);
      currentValues.push(phys);
    }
    if (!currentTimes.length) throw new Error("Pack current signal has no numeric samples");
    const currentAt = (t) => {
      let lo = 0;
      let hi = currentTimes.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (currentTimes[mid] <= t) lo = mid + 1;
        else hi = mid;
      }
      const idx = lo - 1;
      if (idx < 0 || t - currentTimes[idx] > 2.5) return null;
      return currentValues[idx];
    };

    const cells = buildCellVoltageSeries(cfg);
    const minCurrent = Number.isFinite(Number(cfg.resistanceMinCurrent)) ? Math.max(0, Number(cfg.resistanceMinCurrent)) : 10;
    const minDelta = Number.isFinite(Number(cfg.resistanceMinDelta)) ? Math.max(0.1, Number(cfg.resistanceMinDelta)) : 2;
    const maxGap = 8;
    let totalResistance = 0;
    let intervals = 0;
    let usedCells = 0;
    let minR = Infinity;
    let maxR = 0;

    for (const cell of cells) {
      let cellSum = 0;
      let cellCount = 0;
      for (let i = 1; i < cell.points.length; i++) {
        const a = cell.points[i - 1];
        const b = cell.points[i];
        if (b.t - a.t > maxGap) continue;
        const i1 = currentAt(a.t);
        const i2 = currentAt(b.t);
        if (i1 === null || i2 === null) continue;
        if (Math.abs(i1) < minCurrent || Math.abs(i2) < minCurrent) continue;
        const di = i2 - i1;
        if (Math.abs(di) < minDelta) continue;
        const r = Math.abs((b.v - a.v) / di);
        if (!Number.isFinite(r) || r <= 0.0001 || r >= 0.1) continue;
        cellSum += r;
        cellCount++;
        totalResistance += r;
        intervals++;
        minR = Math.min(minR, r);
        maxR = Math.max(maxR, r);
      }
      if (cellCount > 0) {
        usedCells++;
        state.cellResistances.set(cell.idx, { mOhm: (cellSum / cellCount) * 1000, intervals: cellCount });
      }
    }

    if (intervals === 0) throw new Error(`No cell/current pairs met |I|≥${minCurrent} A and ΔI≥${minDelta.toFixed(1)} A`);
    const average = totalResistance / intervals;
    state.cellResistanceCalculated = true;
    renderBatteryMap();
    el.cellResistanceResult.textContent =
      `Cell resistance: ${(average * 1000).toFixed(2)} mΩ average · ${usedCells}/${cells.length} cells · ${intervals} intervals · |I|≥${minCurrent} A · ΔI≥${minDelta} A`;
    el.cellResistanceResult.title =
      `Average of ${intervals} valid ΔV/ΔI intervals. Per-interval range ${(minR * 1000).toFixed(2)}–${(maxR * 1000).toFixed(2)} mΩ; |I|≥${minCurrent} A; min ΔI ${minDelta.toFixed(1)} A; max sample gap ${maxGap} s.`;
  } catch (err) {
    if (el.cellResistanceResult) el.cellResistanceResult.textContent = `Cell resistance: error — ${err.message}`;
    console.error("Cell resistance calculation failed", err);
  } finally {
    button.disabled = false;
    button.textContent = oldLabel;
  }
}

function renderBatteryMap() {
  if (!state.trace) return;
  const cfg = state.batteryConfig;
  const targetCount = cfg.cellCount;
  const cells = [];

  if (cfg.sourceMode === "dbc_pattern" && state.dbc.size > 0) {
    let rx = null;
    try {
      rx = new RegExp(cfg.dbcPattern, "i");
    } catch {
      rx = null;
    }
    const matched = [];
    for (const msg of state.dbc.values()) {
      for (const s of msg.signals) {
        const hit = rx ? rx.test(s.name) : s.name.toLowerCase().includes(cfg.dbcPattern.toLowerCase());
        if (hit) {
          const numM = /(\d+)/.exec(s.name);
          matched.push({ canId: msg.canId, sig: s, num: numM ? Number(numM[1]) : 9999 });
        }
      }
    }
    matched.sort((a, b) => a.num - b.num || a.sig.name.localeCompare(b.sig.name));
    for (const item of matched.slice(0, targetCount)) {
      const flist = state.trace.byId.get(item.canId);
      const fr = findLatestFrameUpTo(flist, state.simTime);
      if (!fr) continue;
      const { phys } = extractSignal(fr.data, item.sig);
      cells.push({ cid: item.canId, idx: cells.length + 1, label: item.sig.name, v: phys });
    }
  } else if (cfg.sourceMode === "sequential") {
    const numFrames = Math.ceil(targetCount / cfg.seqPerFrame);
    for (let fIdx = 0; fIdx < numFrames && cells.length < targetCount; fIdx++) {
      const cid = cfg.seqStartId + fIdx;
      const flist = state.trace.byId.get(cid);
      const fr = findLatestFrameUpTo(flist, state.simTime);
      if (!fr) continue;
      for (let c = 0; c < cfg.seqPerFrame && cells.length < targetCount; c++) {
        // Compute Motorola start bit for cell c of width seqBits
        const bitOffset = c * cfg.seqBits;
        const byteIdx = Math.floor(bitOffset / 8);
        const bitInByte = 7 - (bitOffset % 8);
        const startBit = byteIdx * 8 + bitInByte;
        if (byteIdx >= fr.data.length) break;
        const { phys } = extractSignal(fr.data, {
          start: startBit,
          length: cfg.seqBits,
          endian: "big",
          signed: false,
          scale: cfg.seqScale,
          offset: cfg.seqOffset,
        });
        cells.push({ cid, idx: cells.length + 1, v: Math.round(phys * 1000) / 1000 });
      }
    }
  } else {
    // XCB Default 96-cell order
    for (const cid of CELL_FRAME_IDS) {
      if (cells.length >= targetCount) break;
      const flist = state.trace.byId.get(cid);
      const fr = findLatestFrameUpTo(flist, state.simTime);
      if (!fr) continue;
      const h = Array.from(fr.data)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const count = cid === 0x5e0 ? 1 : 5;
      for (let i = 0; i < count && cells.length < targetCount; i++) {
        const sub = h.slice(i * 3, i * 3 + 3);
        if (sub.length === 3) {
          const raw = parseInt(sub, 16);
          const v = Math.round((raw * 0.001 + 2.0) * 1000) / 1000;
          cells.push({ cid, idx: cells.length + 1, v });
        }
      }
    }
  }

  if (cells.length === 0) {
    el.cellPackStats.textContent = `0/${targetCount} cells decoded (check source mode / DBC pattern)`;
    el.cellsGrid.innerHTML = "";
    return;
  }

  const vals = cells.map((c) => c.v);
  const mn = Math.min(...vals);
  const mx = Math.max(...vals);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sum = vals.reduce((a, b) => a + b, 0);
  const span = Math.max(mx - mn, 0.001);

  el.cellPackStats.textContent =
    `${cells.length}/${targetCount} cells | Min: ${mn.toFixed(3)} V | Max: ${mx.toFixed(3)} V | ` +
    `Delta: ${((mx - mn) * 1000).toFixed(1)} mV | Mean: ${mean.toFixed(4)} V | Sum: ${sum.toFixed(2)} V`;

  el.cellsGrid.innerHTML = cells
    .map((c) => {
      const ratio = (c.v - mn) / span;
      const hue = Math.round(195 - ratio * 155);
      const resistance = state.cellResistances.get(c.idx);
      const resistanceText = resistance ? `${resistance.mOhm.toFixed(2)} mΩ` : "—";
      return `
        <div class="cell-tile" title="${escapeHtml(c.label || `Cell ${c.idx}`)} (0x${c.cid.toString(16).toUpperCase()})${resistance ? ` · ${resistance.mOhm.toFixed(2)} mΩ` : ""}" style="background:hsla(${hue}, 70%, 45%, 0.16);border-color:hsla(${hue}, 70%, 55%, 0.45);">
          <div class="cell-id">C${String(c.idx).padStart(2, "0")}</div>
          <div class="cell-v" style="color:hsl(${hue}, 85%, 72%)">${c.v.toFixed(3)}</div>
          ${state.cellResistanceCalculated ? `<div class="cell-r">${resistanceText}</div>` : ""}
        </div>
      `;
    })
    .join("");
}

async function fetchSavedLayouts() {
  try {
    const res = await fetch("/api/layouts");
    const data = await res.json();
    state.savedLayouts = data.layouts || {};
    renderLayoutSelect();
  } catch {}
}

function renderLayoutSelect() {
  const names = Object.keys(state.savedLayouts).sort();
  const current = state.selectedLayout && names.includes(state.selectedLayout) ? state.selectedLayout : "";
  el.layoutSelect.innerHTML =
    `<option value="">(none)</option>` +
    names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
  el.layoutSelect.value = current;
}

function applySavedLayout(name) {
  const lay = state.savedLayouts[name];
  if (!lay) return;

  state.chartZoom = null;
  updateChartZoomUi();
  state.chartSignals = [];
  for (const cs of lay.chartSignals || []) {
    const sig = state.dbc.get(cs.canId)?.signals.find((s) => s.name === cs.sigName);
    if (sig) {
      addSignalToChart(cs.canId, sig, false);
      if (cs.color && state.chartSignals.length > 0) {
        state.chartSignals[state.chartSignals.length - 1].color = cs.color;
      }
    }
  }

  state.gauges = [];
  state.lastGaugeSignature = "";
  for (const gs of lay.gauges || []) {
    const sig = state.dbc.get(gs.canId)?.signals.find((s) => s.name === gs.sigName);
    if (sig) {
      addSignalToGauge(gs.canId, sig, gs.min, gs.max, false, gs.viewMode || "arc");
      if (gs.color && state.gauges.length > 0) {
        state.gauges[state.gauges.length - 1].color = gs.color;
      }
    }
  }

  if (lay.chartOptions) {
    state.normalizedChart = Boolean(lay.chartOptions.normalized);
    el.chkNormalize.checked = state.normalizedChart;
    state.showChartMarkers = lay.chartOptions.showMarkers !== false;
    el.chkShowMarkers.checked = state.showChartMarkers;
    state.windowSec = lay.chartOptions.windowSec || "5";
    el.windowSelect.value = state.windowSec;
    if (lay.chartOptions.customWindowSec) {
      state.customWindowSec = lay.chartOptions.customWindowSec;
      el.customWindowSec.value = String(state.customWindowSec);
    }
    el.customWindowSec.style.display = state.windowSec === "custom" ? "inline-block" : "none";
  }

  if (lay.batteryConfig) {
    applyBatteryConfigToUI(lay.batteryConfig);
    renderBatteryMap();
  }

  renderSidebar();
  renderChartAndGauges();
}

function applyReplayStatus(rep) {
  if (!rep) return;
  const active = Boolean(rep.active);
  const paused = Boolean(rep.paused);
  el.repStatusBadge.textContent = active ? (paused ? "Paused" : "Replaying") : "Idle";
  el.repStatusBadge.className = active ? (paused ? "badge badge-warn" : "badge badge-ok") : "badge badge-info";

  el.btnRepStart.disabled = active;
  el.btnRepPause.disabled = !active;
  el.btnRepPause.textContent = paused ? "Resume" : "Pause";
  el.btnRepStop.disabled = !active;

  const pct = rep.totalFrames > 0 ? Math.min(100, (rep.index / rep.totalFrames) * 100) : 0;
  el.repProgressBar.style.width = `${pct.toFixed(1)}%`;
  el.repStatusText.textContent =
    rep.totalFrames > 0
      ? `${rep.index.toLocaleString()} / ${rep.totalFrames.toLocaleString()} frames (${pct.toFixed(1)}%) | ` +
        `t=${rep.currentT}s / ${rep.totalDuration}s | Sent: ${rep.sentCount} | Err: ${rep.errorCount}`
      : "Ready";
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function switchTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".view-pane").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
  if (tabName === "live") {
    requestAnimationFrame(() => chart.draw());
  }
}

async function handleRecStart() {
  try {
    const res = await apiPost("/api/record/start", {
      format: el.recFormat.value,
      fileName: el.recFileName.value.trim(),
    });
    appendAdapterLog(`Recording started -> ${res.recorder.fileName}`);
  } catch (err) {
    appendAdapterLog(`Record start error: ${err.message}`);
  }
}

async function handleRecPauseToggle() {
  try {
    const isPaused = Boolean(state.adapterSnap?.recorder?.paused);
    const res = await apiPost(isPaused ? "/api/record/resume" : "/api/record/pause");
    appendAdapterLog(res.recorder.paused ? "Recording paused." : "Recording resumed.");
  } catch (err) {
    appendAdapterLog(`Record pause error: ${err.message}`);
  }
}

async function handleRecStop() {
  try {
    const res = await apiPost("/api/record/stop");
    appendAdapterLog(`Recording saved: ${res.recorder.fileName} (${res.recorder.frameCount} frames)`);
    await loadWorkspaceList(false);
  } catch (err) {
    appendAdapterLog(`Record stop error: ${err.message}`);
  }
}

async function handleInjectMarker() {
  try {
    const label = el.mainMarkerLabel.value.trim();
    const res = await apiPost("/api/record/marker", { label });
    el.mainMarkerLabel.value = "";
    appendAdapterLog(`Marker #${res.marker.index} injected: "${res.marker.label}"`);
  } catch (err) {
    appendAdapterLog(`Marker error: ${err.message}`);
  }
}

function exportTraceAsCandump() {
  if (!state.trace) {
    window.alert("No CAN log is loaded.");
    return;
  }
  const frames = state.trace.frames || [];
  const markers = state.liveHwMode ? state.liveMarkers : state.trace.meta?.markers || [];
  const events = [];
  for (const fr of frames) events.push({ t: fr.t, kind: "frame", fr });
  let markerIndex = 0;
  for (const mk of markers) events.push({ t: Number(mk.t) || 0, kind: "marker", index: ++markerIndex, label: mk.label || "Marker" });
  events.sort((a, b) => a.t - b.t || (a.kind === "marker" ? -1 : 1));

  const lines = [];
  for (const event of events) {
    if (event.kind === "marker") {
      lines.push(`# (${event.t.toFixed(6)}) MARKER #${event.index}: ${String(event.label).replace(/[\r\n]+/g, " ")}`);
      continue;
    }
    const fr = event.fr;
    const ext = Boolean(fr.ext) || fr.canId > 0x7ff;
    const id = ext ? fr.canId.toString(16).toUpperCase().padStart(8, "0") : fr.canId.toString(16).toUpperCase().padStart(3, "0");
    const data = fr.data ? Array.from(fr.data, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase() : "";
    if (fr.fdf) {
      const flags = (fr.brs ? 1 : 0) | (fr.esi ? 2 : 0) | 4;
      lines.push(`(${event.t.toFixed(6)}) xcb0 ${id}##${flags.toString(16).toUpperCase()}${data}`);
    } else if (fr.rtr) {
      lines.push(`(${event.t.toFixed(6)}) xcb0 ${id}#R${fr.dlc ?? Math.floor(data.length / 2)}`);
    } else {
      lines.push(`(${event.t.toFixed(6)}) xcb0 ${id}#${data}`);
    }
  }
  lines.push("");
  const base = state.liveHwMode
    ? "live"
    : String(state.traceName || "trace").replace(/\.(candump|asc|blf|log|trc)$/i, "");
  const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${base}.candump`;
  a.click();
  URL.revokeObjectURL(url);
}

function exportDbcFile() {
  const fullDbc = serializeFullDBC(state.dbc, state.dbcMeta);
  const blob = new Blob([fullDbc], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = state.dbcName ? state.dbcName.replace(/\.dbc$/i, "-edited.dbc") : "xcb-edited.dbc";
  a.click();
  URL.revokeObjectURL(url);
}

async function saveDbcToWorkspaceFile() {
  const defaultName = state.dbcName || "megane-etech-xcb.dbc";
  const fileName = window.prompt("Save DBC to workspace file:", defaultName);
  if (!fileName) return;
  try {
    const content = serializeFullDBC(state.dbc, state.dbcMeta);
    const res = await apiPost("/api/workspace-save-dbc", { fileName, content });
    state.dbcName = res.fileName;
    state.rawDbcText = content;
    await loadWorkspaceList(false);
    el.wsDbcSelect.value = res.fileName;
    refreshAllAfterLoad();
    appendAdapterLog(`Saved DBC to workspace: ${res.fileName}`);
  } catch (err) {
    window.alert(`Failed to save DBC: ${err.message}`);
  }
}

function bindEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Independent File Loading
  el.btnLoadLog.addEventListener("click", () => loadLogFromWorkspace(el.wsTraceSelect.value));
  el.btnLoadDbc.addEventListener("click", () => loadDbcFromWorkspace(el.wsDbcSelect.value));
  el.wsTraceSelect.addEventListener("change", () => loadLogFromWorkspace(el.wsTraceSelect.value));
  el.wsDbcSelect.addEventListener("change", () => loadDbcFromWorkspace(el.wsDbcSelect.value));
  el.btnRefreshWorkspace.addEventListener("click", () => loadWorkspaceList(false));

  el.uploadTrace.addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const info = { name: f.name, size: f.size, mtime: new Date(f.lastModified).toISOString() };
    if (/\.blf$/i.test(f.name)) {
      applyTraceObject(await parseBlf(await f.arrayBuffer()), f.name, info);
    } else {
      applyTraceText(await f.text(), f.name, info);
    }
  });

  el.uploadDbc.addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    applyDbcText(await f.text(), f.name, { name: f.name, size: f.size, mtime: new Date(f.lastModified).toISOString() });
  });

  el.btnExportDbc.addEventListener("click", exportDbcFile);
  el.btnExportDbcFilesTab.addEventListener("click", exportDbcFile);
  el.btnExportCandump.addEventListener("click", exportTraceAsCandump);

  // Global Record & Marker Controls
  el.btnMainRecStart.addEventListener("click", handleRecStart);
  el.btnMainRecPause.addEventListener("click", handleRecPauseToggle);
  el.btnMainRecStop.addEventListener("click", handleRecStop);
  el.btnMainMarker.addEventListener("click", handleInjectMarker);
  el.mainMarkerLabel.addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleInjectMarker();
  });

  el.btnRecStart.addEventListener("click", handleRecStart);
  el.btnRecPause.addEventListener("click", handleRecPauseToggle);
  el.btnRecStop.addEventListener("click", handleRecStop);

  // Playback transport
  el.btnPlayPause.addEventListener("click", () => {
    if (!state.trace || state.liveHwMode) return;
    if (!state.isPlaying && state.simTime >= state.trace.tEnd - 0.001) state.simTime = state.trace.tStart;
    const starting = !state.isPlaying;
    state.isPlaying = starting;
    if (starting && state.chartZoom) {
      state.chartZoom = null;
      updateChartZoomUi();
    }
    el.btnPlayPause.textContent = state.isPlaying ? "Pause" : "Play";
    updateTimeReadout();
  });

  el.btnReset.addEventListener("click", () => {
    if (!state.trace || state.liveHwMode) return;
    state.isPlaying = false;
    state.chartZoom = null;
    updateChartZoomUi();
    el.btnPlayPause.textContent = "Play";
    state.simTime = state.trace.tStart;
    el.timelineSlider.value = String(state.simTime);
    updateTimeReadout();
    renderChartAndGauges();
    renderBatteryMap();
  });

  el.speedPreset.addEventListener("change", () => {
    state.speed = Number(el.speedPreset.value) || 1;
    el.customSpeed.value = String(state.speed);
    updateTimeReadout();
  });

  el.customSpeed.addEventListener("change", () => {
    state.speed = Math.max(0.05, Math.min(100, Number(el.customSpeed.value) || 1));
    updateTimeReadout();
  });

  el.windowSelect.addEventListener("change", () => {
    state.windowSec = el.windowSelect.value;
    state.chartZoom = null;
    updateChartZoomUi();
    el.customWindowSec.style.display = state.windowSec === "custom" ? "inline-block" : "none";
    renderChartAndGauges();
  });

  el.customWindowSec.addEventListener("input", () => {
    state.customWindowSec = Math.max(0.5, Number(el.customWindowSec.value) || 15);
    state.chartZoom = null;
    updateChartZoomUi();
    renderChartAndGauges();
  });

  el.chkLoop.addEventListener("change", () => {
    state.loop = el.chkLoop.checked;
  });

  el.timelineSlider.addEventListener("input", () => {
    if (!state.trace || state.liveHwMode) return;
    state.chartZoom = null;
    updateChartZoomUi();
    state.simTime = Number(el.timelineSlider.value);
    updateTimeReadout();
    renderChartAndGauges();
    renderBatteryMap();
  });

  el.chkNormalize.addEventListener("change", () => {
    state.normalizedChart = el.chkNormalize.checked;
    renderChartAndGauges();
  });

  el.chkShowMarkers.addEventListener("change", () => {
    state.showChartMarkers = el.chkShowMarkers.checked;
    renderChartAndGauges();
  });

  window.addEventListener("xcb:ddt4all-session", (event) => {
    if (!event.detail?.active) return;
    const wasLive = state.liveHwMode;
    beginLiveChartBuffer();
    if (!wasLive) appendAdapterLog("DDT4all session started; live chart buffer is now active.");
  });

  el.btnResetZoom.addEventListener("click", () => {
    resetChartZoom();
  });

  el.chartLegend.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-chart]");
    if (!button) return;
    removeSignalFromChart(button.dataset.removeChart);
  });

  el.btnClearChart.addEventListener("click", () => {
    state.chartSignals = [];
    renderSidebar();
    renderChartAndGauges();
  });

  el.btnClearGauges.addEventListener("click", () => {
    state.gauges = [];
    renderSidebar();
    renderChartAndGauges();
  });

  // Delegated gauge card events (never lost when live values update!)
  el.gaugesGrid.addEventListener("click", (e) => {
    const rmBtn = e.target.closest("[data-remove-gauge]");
    if (rmBtn) {
      e.stopPropagation();
      removeGauge(rmBtn.dataset.removeGauge);
      return;
    }
    const modeBtn = e.target.closest("[data-toggle-gauge-mode]");
    if (modeBtn) {
      e.stopPropagation();
      const oldKey = modeBtn.dataset.toggleGaugeMode;
      const g = state.gauges.find((x) => x.key === oldKey);
      if (g) {
        const nextMode = g.viewMode === "bitfield" ? "arc" : "bitfield";
        const newKey = `${g.canId}:${g.sigDef.name}:${nextMode}`;
        if (!state.gauges.some((x) => x.key === newKey)) {
          g.viewMode = nextMode;
          g.key = newKey;
          state.lastGaugeSignature = "";
          renderSidebar();
          renderChartAndGauges();
        }
      }
    }
  });

  el.gaugesGrid.addEventListener("change", (e) => {
    const minInp = e.target.closest("[data-gauge-min]");
    if (minInp) {
      const g = state.gauges.find((x) => x.key === minInp.dataset.gaugeMin);
      if (g) {
        g.min = Number(minInp.value);
        renderChartAndGauges();
      }
      return;
    }
    const maxInp = e.target.closest("[data-gauge-max]");
    if (maxInp) {
      const g = state.gauges.find((x) => x.key === maxInp.dataset.gaugeMax);
      if (g) {
        g.max = Number(maxInp.value);
        renderChartAndGauges();
      }
    }
  });

  // Saved Layouts
  el.btnLoadLayout.addEventListener("click", () => {
    if (!el.layoutSelect.value) return;
    state.selectedLayout = el.layoutSelect.value;
    localStorage.setItem("xcb.selectedLayout", state.selectedLayout);
    applySavedLayout(state.selectedLayout);
  });

  el.layoutSelect.addEventListener("change", () => {
    state.selectedLayout = el.layoutSelect.value;
    if (state.selectedLayout) localStorage.setItem("xcb.selectedLayout", state.selectedLayout);
    else localStorage.removeItem("xcb.selectedLayout");
  });

  el.btnSaveLayout.addEventListener("click", async () => {
    const defName = el.layoutSelect.value || "Megane EV Layout";
    const name = window.prompt("Layout name:", defName);
    if (!name || !name.trim()) return;
    const layout = {
      chartSignals: state.chartSignals.map((s) => ({ canId: s.canId, sigName: s.sigDef.name, color: s.color })),
      gauges: state.gauges.map((g) => ({
        canId: g.canId,
        sigName: g.sigDef.name,
        color: g.color,
        min: g.min,
        max: g.max,
        viewMode: g.viewMode,
      })),
      chartOptions: {
        normalized: state.normalizedChart,
        showMarkers: state.showChartMarkers,
        windowSec: state.windowSec,
        customWindowSec: state.customWindowSec,
      },
      batteryConfig: state.batteryConfig,
    };
    try {
      const res = await apiPost("/api/layouts", { name: name.trim(), layout });
      state.savedLayouts = res.layouts || {};
      state.selectedLayout = name.trim();
      localStorage.setItem("xcb.selectedLayout", state.selectedLayout);
      renderLayoutSelect();
    } catch (err) {
      window.alert(`Failed to save layout: ${err.message}`);
    }
  });

  el.btnDeleteLayout.addEventListener("click", async () => {
    const name = el.layoutSelect.value;
    if (!name) return;
    try {
      const res = await apiPost("/api/layouts", { action: "delete", name });
      state.savedLayouts = res.layouts || {};
      if (!state.savedLayouts[state.selectedLayout]) {
        state.selectedLayout = "";
        localStorage.removeItem("xcb.selectedLayout");
      }
      renderLayoutSelect();
    } catch (err) {
      window.alert(`Failed to delete layout: ${err.message}`);
    }
  });

  // Tools Tab: Sub-tool Switcher, Configurable Battery Map & Log Replay
  document.querySelectorAll(".subtool-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = btn.dataset.subtool;
      document.querySelectorAll(".subtool-btn").forEach((b) => {
        const active = b.dataset.subtool === sub;
        b.classList.toggle("active", active);
        b.classList.toggle("btn-primary", active);
      });
      document.querySelectorAll(".subtool-pane").forEach((p) => p.classList.toggle("active", p.id === `subtool-${sub}`));
    });
  });

  el.btnApplyBatConfig.addEventListener("click", () => {
    readBatteryConfigFromUI();
    resetCellResistanceResult();
    renderBatteryMap();
  });

  el.btnCalcCellResistance.addEventListener("click", calculateCellResistance);

  el.btnRepStart.addEventListener("click", async () => {
    try {
      const filterStr = el.repFilterIds.value.trim();
      const filterIds = filterStr
        ? filterStr
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => (s.toLowerCase().startsWith("0x") ? parseInt(s, 16) : parseInt(s, 10)))
            .filter((n) => Number.isFinite(n))
        : [];
      const res = await apiPost("/api/replay/start", {
        fileName: el.repTraceSelect.value,
        speed: Number(el.repSpeed.value) || 1,
        loop: el.repLoop.checked,
        filterIds,
      });
      applyReplayStatus(res.replay);
      appendAdapterLog(`Replay started: ${res.replay.fileName} (${res.replay.totalFrames} frames @ ${res.replay.speed}x)`);
    } catch (err) {
      window.alert(`Replay failed: ${err.message}`);
      appendAdapterLog(`Replay error: ${err.message}`);
    }
  });

  el.btnRepPause.addEventListener("click", async () => {
    try {
      const paused = el.btnRepPause.textContent === "Resume";
      const res = await apiPost(paused ? "/api/replay/resume" : "/api/replay/pause");
      applyReplayStatus(res.replay);
    } catch (err) {
      appendAdapterLog(`Replay pause error: ${err.message}`);
    }
  });

  el.btnRepStop.addEventListener("click", async () => {
    try {
      const res = await apiPost("/api/replay/stop");
      applyReplayStatus(res.replay);
      appendAdapterLog("Replay stopped.");
    } catch (err) {
      appendAdapterLog(`Replay stop error: ${err.message}`);
    }
  });

  // Adapter Setup Events
  el.adpTransport.addEventListener("change", () => {
    refreshDeviceSelect();
    if (state.adapterPrefs) {
      state.adapterPrefs.transport = el.adpTransport.value;
    }
  });
  el.btnScanAdapters.addEventListener("click", scanAdapters);

  el.btnTopConnect.addEventListener("click", async () => {
    if (state.topConnectBusy) return;
    state.topConnectBusy = true;
    updateTopConnectButton();
    try {
      if (state.adapterSnap?.connected) {
        await apiPost("/api/adapter/disconnect");
        state.liveHwMode = false;
        updateTimeReadout();
        appendAdapterLog("Adapter disconnected.");
      } else {
        const prefs = state.adapterPrefs || {};
        const transport = el.adpTransport.value || prefs.transport || "slcan";
        const target = el.adpDeviceSelect.value || prefs.target || "";
        const res = await apiPost("/api/adapter/connect", { transport, target });
        appendAdapterLog(`Connected: ${res.info.board || res.info.product} (${res.info.firmwareType} ${res.info.firmwareVersion})`);
        saveAdapterPrefs();
        const cfg = { ...adapterSettingsFromControls(), busloadIntervalMs: 500 };
        await apiPost("/api/adapter/start", cfg);
        saveAdapterPrefs();
        beginLiveChartBuffer();
        appendAdapterLog("Live CAN stream started via top-bar Connect.");
      }
    } catch (err) {
      appendAdapterLog(`Top-bar ${state.adapterSnap?.connected ? "disconnect" : "connect"} failed: ${err.message}`);
    } finally {
      state.topConnectBusy = false;
      updateTopConnectButton();
    }
  });

  el.btnConnectAdapter.addEventListener("click", async () => {
    try {
      const transport = el.adpTransport.value;
      const target = el.adpDeviceSelect.value;
      appendAdapterLog(`Connecting via ${transport} (${target || "default"})...`);
      const res = await apiPost("/api/adapter/connect", { transport, target });
      appendAdapterLog(`Connected: ${res.info.board || res.info.product} (${res.info.firmwareType} ${res.info.firmwareVersion})`);
      saveAdapterPrefs();
    } catch (err) {
      appendAdapterLog(`Connect failed: ${err.message}`);
    }
  });

  el.btnDisconnectAdapter.addEventListener("click", async () => {
    try {
      await apiPost("/api/adapter/disconnect");
      state.liveHwMode = false;
      updateTimeReadout();
      appendAdapterLog("Adapter disconnected.");
    } catch (err) {
      appendAdapterLog(`Disconnect error: ${err.message}`);
    }
  });

  el.btnReleaseSerial.addEventListener("click", async () => {
    try {
      appendAdapterLog("Releasing stale Windows COM bridges...");
      const res = await apiPost("/api/adapter/release-serial");
      appendAdapterLog(`COM release: stopped ${res.released || 0} stale bridge(s).`);
      await scanAdapters();
    } catch (err) {
      appendAdapterLog(`COM release failed: ${err.message}`);
    }
  });

  el.btnIdentifyLed.addEventListener("click", async () => {
    try {
      state.ledBlinking = !state.ledBlinking;
      await apiPost("/api/adapter/identify", { blink: state.ledBlinking });
    } catch (err) {
      appendAdapterLog(`Identify error: ${err.message}`);
    }
  });

  el.cfgTermination.addEventListener("change", async () => {
    if (!state.adapterSnap?.connected) return;
    try {
      await apiPost("/api/adapter/termination", { enable: el.cfgTermination.checked });
      appendAdapterLog(`120 Ohm termination: ${el.cfgTermination.checked ? "ON" : "OFF"}`);
    } catch (err) {
      appendAdapterLog(`Termination error: ${err.message}`);
    }
  });

  function beginLiveChartBuffer() {
    if (state.liveHwMode && state.trace?.meta?.format === "Live Hardware Stream") return;
    state.liveHwMode = true;
    state.isPlaying = false;
    state.chartZoom = null;
    updateChartZoomUi();
    state.liveMarkers = [];
    state.trace = {
      frames: [],
      byId: new Map(),
      tStart: 0,
      tEnd: 0,
      duration: 0,
      meta: { format: "Live Hardware Stream", hasFd: false, markers: [] },
    };
    state.profiles.clear();
    resetCellResistanceResult();
    state.simTime = 0;
    if (state.windowSec === "full") {
      state.windowSec = "10";
      el.windowSelect.value = "10";
    }
    refreshAllAfterLoad();
  }

  el.btnStartLive.addEventListener("click", async () => {
    try {
      const cfg = { ...adapterSettingsFromControls(), busloadIntervalMs: 500 };
      const res = await apiPost("/api/adapter/start", cfg);
      const nom = res.timings?.nominalTiming;
      const dat = res.timings?.dataTiming;
      el.adpTimingReadout.textContent =
        `Nom: ${nom.actualBaud} bps (${nom.actualSamplePct}% SP, BRP=${nom.brp}, Seg1=${nom.seg1}, Seg2=${nom.seg2}, SJW=${nom.sjw})` +
        (dat ? ` | FD Data: ${dat.actualBaud} bps (${dat.actualSamplePct}% SP, BRP=${dat.brp}, Seg1=${dat.seg1}, Seg2=${dat.seg2}, SJW=${dat.sjw})` : " | Classic CAN");

      saveAdapterPrefs();
      beginLiveChartBuffer();
      appendAdapterLog("Live CAN stream started.");
    } catch (err) {
      appendAdapterLog(`Start failed: ${err.message}`);
    }
  });

  el.btnStopLive.addEventListener("click", async () => {
    try {
      await apiPost("/api/adapter/stop");
      appendAdapterLog("Bus stopped (live buffer retained for offline inspection).");
      state.liveHwMode = false;
      if (state.trace) {
        state.trace.meta.markers = [...state.liveMarkers];
        el.timelineSlider.min = String(state.trace.tStart);
        el.timelineSlider.max = String(Math.max(state.trace.tEnd, state.trace.tStart + 0.001));
        el.timelineSlider.value = String(state.trace.tEnd);
      }
      refreshAllAfterLoad();
    } catch (err) {
      appendAdapterLog(`Stop failed: ${err.message}`);
    }
  });

  el.btnRecoverBus.addEventListener("click", async () => {
    try {
      await apiPost("/api/adapter/recover");
      appendAdapterLog("Manual Bus-Off recovery triggered.");
    } catch (err) {
      appendAdapterLog(`Recover error: ${err.message}`);
    }
  });

  el.btnSendTx.addEventListener("click", async () => {
    try {
      const canId = parseInt(el.txCanId.value.trim().replace(/^0x/i, ""), 16);
      const dataHex = el.txDataHex.value.replace(/[^0-9a-fA-F]/g, "");
      await apiPost("/api/adapter/send", {
        canId,
        ext: el.txExt.checked,
        fdf: el.txFdf.checked,
        brs: el.txBrs.checked,
        rtr: el.txRtr.checked,
        dataHex,
      });
      appendAdapterLog(`TX 0x${canId.toString(16).toUpperCase()} [${dataHex.length / 2}B]`);
    } catch (err) {
      appendAdapterLog(`TX error: ${err.message}`);
    }
  });

  // Sidebar hide/show toggle
  const setSidebarHidden = (hidden) => {
    el.mainLayout.classList.toggle("sidebar-hidden", hidden);
    el.btnShowSidebar.style.display = hidden ? "inline-flex" : "none";
    requestAnimationFrame(() => chart.draw());
  };
  el.btnHideSidebar.addEventListener("click", () => setSidebarHidden(true));
  el.btnShowSidebar.addEventListener("click", () => setSidebarHidden(false));

  // Sidebar & DBC Editor Events
  el.sidebarSearch.addEventListener("input", () => {
    state.sidebarSearch = el.sidebarSearch.value;
    renderSidebar();
  });

  document.querySelectorAll("[data-sidefilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-sidefilter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.sidebarFilter = btn.dataset.sidefilter;
      renderSidebar();
    });
  });

  el.discFilter.addEventListener("change", renderDiscoveryTable);
  el.discSearch.addEventListener("input", renderDiscoveryTable);

  el.btnAddCustomId.addEventListener("click", () => {
    const raw = window.prompt("Enter CAN ID (hex like 0x123 or decimal):", "0x700");
    if (!raw) return;
    const s = raw.trim();
    const cid = s.toLowerCase().startsWith("0x") ? parseInt(s, 16) : parseInt(s, 10);
    if (!Number.isFinite(cid) || cid < 0 || cid > 0x1fffffff) return;
    ensureDbcMessage(cid);
    loadIdIntoEditor(cid);
    refreshAllAfterLoad();
  });

  el.btnSaveMsg.addEventListener("click", saveCurrentMessageHeader);
  el.btnSaveDbcToFile.addEventListener("click", saveDbcToWorkspaceFile);

  el.btnNewSignal.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    loadNewSignalDefaults(state.selectedDiscId);
    renderEditorAll();
  });

  el.btnSplitFlags.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    splitByteIntoOneBitFlags(state.selectedDiscId, Number(el.splitByteIdx.value) || 0);
  });

  el.pgQuickFlagBtn.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    addOneBitFlagSignal(state.selectedDiscId, Number(el.pgStart.value) || 0);
  });

  el.btnAutoMinMax.addEventListener("click", () => {
    const sig = readPlaygroundSignal();
    const mn = sig.signed ? -(1 << (sig.length - 1)) * sig.scale + sig.offset : sig.offset;
    const mx = sig.signed
      ? ((1 << (sig.length - 1)) - 1) * sig.scale + sig.offset
      : (Math.pow(2, sig.length) - 1) * sig.scale + sig.offset;
    el.pgMin.value = String(Number(mn.toFixed(4)));
    el.pgMax.value = String(Number(mx.toFixed(4)));
    renderEditorPreviewOnly();
  });

  el.btnPresetBoolVal.addEventListener("click", () => {
    state.editingValMap = { "0": "Off", "1": "On" };
    renderValTableEditor();
    renderEditorPreviewOnly();
  });

  el.btnAddValEntry.addEventListener("click", () => {
    let nextKey = 0;
    while (String(nextKey) in state.editingValMap) nextKey++;
    state.editingValMap[String(nextKey)] = `State_${nextKey}`;
    renderValTableEditor();
    renderEditorPreviewOnly();
  });

  [
    el.edMsgName, el.edMsgDlc, el.edMsgTx, el.edMsgComment,
    el.pgName, el.pgStart, el.pgLen, el.pgEndian, el.pgSigned,
    el.pgScale, el.pgOffset, el.pgUnit, el.pgMin, el.pgMax, el.pgRx, el.pgSigComment,
  ].forEach((inp) => {
    inp.addEventListener("input", renderEditorPreviewOnly);
  });

  el.pgPlotBtn.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    addSignalToChart(state.selectedDiscId, readPlaygroundSignal());
    switchTab("live");
  });

  el.pgGaugeBtn.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    addSignalToGauge(state.selectedDiscId, readPlaygroundSignal(), null, null, true, "arc");
    switchTab("live");
  });

  el.pgBitfieldGaugeBtn.addEventListener("click", () => {
    if (state.selectedDiscId === null) return;
    addSignalToGauge(state.selectedDiscId, readPlaygroundSignal(), null, null, true, "bitfield");
    switchTab("live");
  });

  el.pgSaveBtn.addEventListener("click", () => {
    saveCurrentSignalToDbc();
    el.pgSaveBtn.textContent = "Saved!";
    setTimeout(() => (el.pgSaveBtn.textContent = "Save / Update Signal"), 1000);
  });

  // Top-right Shortcut Mode Switch + Shortcut Editor Controls + Global Keydown
  el.btnShortcutMode.addEventListener("click", () => {
    state.shortcutMode = !state.shortcutMode;
    el.btnShortcutMode.classList.toggle("active", state.shortcutMode);
    const span = el.btnShortcutMode.querySelector("span");
    if (span) span.textContent = state.shortcutMode ? "Shortcuts: ON" : "Shortcuts: OFF";
    if (state.shortcutMode && document.activeElement && isEditableElement(document.activeElement)) {
      document.activeElement.blur();
    }
    renderShortcutCheatSheet();
  });

  el.btnSaveShortcuts.addEventListener("click", async () => {
    try {
      await apiPost("/api/shortcuts", { shortcuts: state.shortcuts });
      el.btnSaveShortcuts.textContent = "Saved!";
      setTimeout(() => (el.btnSaveShortcuts.textContent = "Save Shortcuts"), 1100);
    } catch (err) {
      window.alert(`Failed to save shortcuts: ${err.message}`);
    }
  });

  el.btnResetShortcuts.addEventListener("click", () => {
    state.shortcuts = DEFAULT_SHORTCUTS.map((s) => ({ ...s }));
    state.bindingShortcutId = null;
    renderShortcutsEditor();
  });

  document.addEventListener("keydown", (e) => {
    // 1. Key-binding capture mode inside Shortcut Editor
    if (state.bindingShortcutId !== null) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        state.bindingShortcutId = null;
        renderShortcutsEditor();
        return;
      }
      const combo = normalizeKeyCombo(e);
      if (!combo) return;
      const targetSc = state.shortcuts.find((x) => x.id === state.bindingShortcutId);
      if (targetSc) targetSc.key = combo;
      state.bindingShortcutId = null;
      renderShortcutsEditor();
      return;
    }

    // 2. Only trigger shortcuts when top-right Shortcut Mode switch is ON AND not typing in a field
    if (!state.shortcutMode) return;
    if (isEditableElement(e.target)) return;
    if (e.repeat) return;

    const combo = normalizeKeyCombo(e);
    if (!combo) return;
    const matched = state.shortcuts.find((sc) => sc.key && sc.key === combo);
    if (matched) {
      e.preventDefault();
      executeShortcutAction(matched);
    }
  });

  window.addEventListener("resize", () => chart.draw());
}

function renderShortcutCheatSheet() {
  if (!el.shortcutCheatSheet || !el.shortcutCheatBody) return;
  el.shortcutCheatSheet.hidden = !state.shortcutMode;
  if (!state.shortcutMode) return;
  el.shortcutCheatBody.innerHTML = state.shortcuts
    .map((sc) => {
      const key = sc.key ? String(sc.key) : "—";
      const message = sc.message ? String(sc.message) : "";
      return `<div class="shortcut-cheat-row">
        <kbd>${escapeHtml(key)}</kbd>
        <div class="shortcut-cheat-text">
          <strong>${escapeHtml(sc.action)}</strong>
          ${message ? `<span>${escapeHtml(message)}</span>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

async function fetchShortcuts() {
  try {
    const res = await fetch("/api/shortcuts");
    const data = await res.json();
    if (Array.isArray(data.shortcuts) && data.shortcuts.length > 0) {
      const byId = new Map(data.shortcuts.map((s) => [s.id, s]));
      state.shortcuts = DEFAULT_SHORTCUTS.map((def) => {
        const saved = byId.get(def.id);
        return saved ? { ...def, key: saved.key ?? def.key, message: saved.message ?? def.message } : { ...def };
      });
    }
  } catch {}
  renderShortcutsEditor();
}

function renderShortcutsEditor() {
  if (!el.shortcutsTableBody) return;
  el.shortcutsTableBody.innerHTML = state.shortcuts
    .map((sc) => {
      const isListening = state.bindingShortcutId === sc.id;
      const keyLabel = isListening ? "Press any key..." : sc.key || "(none)";
      const msgCol = sc.editableMsg
        ? `<input type="text" value="${escapeHtml(sc.message)}" data-sc-msg="${sc.id}" style="width:100%;" placeholder="Marker message..." title="Marker label injected when this shortcut is pressed" />`
        : `<span style="font-family:var(--sans);color:var(--text-dim);">${escapeHtml(
            sc.id === "rec_toggle"
              ? "Starts recording (or stops if already recording)"
              : sc.id === "rec_pause"
              ? "Pauses or resumes active dump recording"
              : "Toggles Play / Pause during offline log playback"
          )}</span>`;
      return `
        <tr>
          <td style="font-family:var(--sans);font-weight:600;">${escapeHtml(sc.action)}</td>
          <td>
            <button type="button" class="btn btn-sm key-bind-btn ${isListening ? "listening" : ""}" data-sc-bind="${sc.id}" title="Click and press a key to assign shortcut">${escapeHtml(keyLabel)}</button>
          </td>
          <td>${msgCol}</td>
          <td>
            <button type="button" class="icon-btn" data-sc-clear="${sc.id}" title="Clear shortcut key">&times;</button>
          </td>
        </tr>`;
    })
    .join("");

  el.shortcutsTableBody.querySelectorAll("[data-sc-bind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bindingShortcutId = state.bindingShortcutId === btn.dataset.scBind ? null : btn.dataset.scBind;
      renderShortcutsEditor();
    });
  });

  el.shortcutsTableBody.querySelectorAll("[data-sc-clear]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sc = state.shortcuts.find((x) => x.id === btn.dataset.scClear);
      if (sc) sc.key = "";
      if (state.bindingShortcutId === btn.dataset.scClear) state.bindingShortcutId = null;
      renderShortcutsEditor();
    });
  });

  el.shortcutsTableBody.querySelectorAll("[data-sc-msg]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const sc = state.shortcuts.find((x) => x.id === inp.dataset.scMsg);
      if (sc) sc.message = inp.value;
      renderShortcutCheatSheet();
    });
  });
  renderShortcutCheatSheet();
}

function normalizeKeyCombo(e) {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey && e.key.length > 1) parts.push("Shift");
  const k = e.code === "Space" || e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  parts.push(k);
  return parts.join("+");
}

function isEditableElement(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function flashShortcutFeedback(text) {
  const span = el.btnShortcutMode.querySelector("span");
  if (!span) return;
  span.textContent = text;
  clearTimeout(flashShortcutFeedback._timer);
  flashShortcutFeedback._timer = setTimeout(() => {
    span.textContent = state.shortcutMode ? "Shortcuts: ON" : "Shortcuts: OFF";
  }, 1400);
}

async function executeShortcutAction(sc) {
  if (sc.id === "rec_toggle") {
    const isRec = Boolean(state.adapterSnap?.recorder?.active);
    if (isRec) {
      await handleRecStop();
      flashShortcutFeedback("Shortcuts: ON (Stopped)");
    } else {
      await handleRecStart();
      flashShortcutFeedback("Shortcuts: ON (Rec)");
    }
  } else if (sc.id === "rec_pause") {
    if (state.adapterSnap?.recorder?.active) {
      await handleRecPauseToggle();
      flashShortcutFeedback("Shortcuts: ON (Pause/Resume)");
    }
  } else if (sc.id === "play_pause") {
    if (!state.liveHwMode && state.trace) {
      el.btnPlayPause.click();
      flashShortcutFeedback(`Shortcuts: ON (${state.isPlaying ? "Play" : "Pause"})`);
    }
  } else if (sc.id.startsWith("marker_")) {
    const label = sc.message || sc.action;
    try {
      const res = await apiPost("/api/record/marker", { label });
      appendAdapterLog(`Shortcut Marker #${res.marker.index}: "${res.marker.label}"`);
      flashShortcutFeedback(`Marker: ${label.slice(0, 14)}`);
    } catch (err) {
      appendAdapterLog(`Shortcut Marker error: ${err.message}`);
    }
  }
}

function hexToUint8(hex) {
  if (!hex) return new Uint8Array(0);
  const len = Math.floor(hex.length / 2);
  const arr = new Uint8Array(len);
  for (let i = 0; i < len; i++) arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return arr;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

init();
