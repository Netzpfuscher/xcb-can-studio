# XCB CAN Studio

A zero-dependency Node.js web application for exploring, recording, decoding, and diagnosing the CAN buses of a **Renault Megane E-Tech (XCB)**.

It combines an offline trace workbench, a live CAN/CAN-FD adapter interface, a DBC editor and E2E discovery tool, a 96-cell battery map, and a DDT4all-compatible diagnostic screen renderer in one browser UI.

No `npm install` is required: the server uses only Node.js built-in modules, and the browser UI is plain HTML/CSS/JavaScript.

---

## Highlights

- **Offline trace analysis** for Vector `.asc` and Linux `candump` logs, including Classic CAN and CAN-FD.
- **Live adapter support** for an Elmue CANable 2.5 over SLCAN or Candlelight, plus a fully virtual CANable simulator.
- **CAN and CAN-FD** bit timing, ISO-TP, UDS, and SAE J1979 OBD support.
- **Chart & Gauges** with playback, timebase control, multi-signal charts, radial gauges, and saved layouts.
- **DBC Editor & Discovery** with E2E CRC/alive-counter detection, a 64-byte bit matrix, signal testing, DBC editing, and export.
- **96-cell HV battery map** synchronized with playback or live traffic, with a pack-current selector (default `HV_Current_Cand`) and an average cell-resistance calculator using only high-current intervals.
- **Live recording and replay**: binary **Vector BLF** (`.blf`) recording by default, plus `.candump`/`.asc`, user markers embedded in the recording, and replay onto a physical adapter.
- **DDT4all diagnostics**: browse the supplied `ecu_def/ecu.zip`, scan for ECUs with exact/approximate **version matching** against DDT4all `autoidents`, render original layouts, read/write parameters, use a raw request explorer, and optionally write every displayed layout value to the active candump/ASC recording as a **machine-readable JSON marker** after each refresh. Layout marker logging defaults off on every page load; chart labels are shortened while the recording keeps the full JSON. Starting a DDT4all session automatically switches the Chart & Gauges view to the live CAN stream.
- **Virtual ECUs** for testing without hardware: BCM, ESC/ABS, BMS, front camera, audio amplifier, HVAC, and a standard OBD-II ECM.
- **Versioned XCB DBC and analysis**: [`megane-etech-xcb.dbc`](workspace/megane-etech-xcb.dbc) and [`DOCUMENTATION.md`](DOCUMENTATION.md).

---

## Quick Start

Requirements:

- **Node.js 18 or newer** for running from source.
- A modern browser (Chrome, Edge, Firefox, or Safari).
- Optional hardware: Elmue CANable 2.5 or compatible SLCAN adapter.

```bash
cd xcb-can-studio
npm start
```

Then open:

```text
http://127.0.0.1:3456
```

You can also run `node server.js` directly.

### Configuration

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `3456` | HTTP port. The Windows launcher automatically tries the next free port. |
| `XCB_WORKSPACE_DIR` | `xcb-can-studio/workspace` | Folder used for trace/DBC files, recordings, and markers. |

Example:

```bash
PORT=8080 XCB_WORKSPACE_DIR=/path/to/can-workspace npm start
```

The server binds only to `127.0.0.1`; it is not exposed to the network.

### Portable Windows build

The Windows x64 bundle includes Node.js, the app, `ecu.zip`, and a launcher:

- [`release/README-Windows.txt`](release/README-Windows.txt)
- [`release/Start XCB CAN Studio.bat`](<release/Start XCB CAN Studio.bat>)

The Windows bundle does not require Node.js, npm, or Python for the **Virtual** or **SLCAN** transports.

---

## Main Views

### 1. Chart & Gauges

- Load and play `.asc` or `candump` traces from `workspace/`.
- The initial view uses **VehicleSpeedA3_Raw** in a **Full**-trace window; select another window to focus on a shorter interval.
- Play, pause, loop, and scrub with a configurable timebase from `0.1x` to `10x`.
- Sliding chart windows of 2 s, 5 s, 10 s, or the full trace.
- Add any decoded signal as a chart line, with optional 0–100 % normalization.
- Add radial SVG gauges.
- Toggle **Markers** in the chart header to hide marker lines and labels when a trace contains many events.
- Drag a span on the chart to zoom into that time range; double-click or **Reset Zoom** to return.
- Click the chart to move the playback cursor to that point and refresh the gauge/bitfield values.
- Slow signals (1 Hz and below) are held at their last known value, including at the left/right chart edges.
- Use **Normalize (0–100 %)** when plotting signals with very different units (for example pack voltage and vehicle speed) so each signal gets its own vertical scale; leave it off for raw values on a shared axis.
- Save and load complete chart/gauge/bitfield/battery-map layouts. The selected layout is restored on startup; with **(none)** selected, the chart and gauges start empty.

### 2. Files & Metadata

- Independently load a CAN log and a DBC file.
- Inspect trace metadata, frame rates, CAN/CAN-FD detection, and DBC coverage.
- Supports Classic CAN and CAN-FD frame formats.
- The XCB DBC can be loaded from the workspace or uploaded directly.

The XCB DBC is versioned here:

```text
workspace/megane-etech-xcb.dbc
```

### 3. Adapter Setup & Live

- Scan serial ports and Candlelight USB devices.
- Select transport, bitrate, sample point, bus mode, and termination.
- Configure Classic CAN or CAN-FD nominal/data bitrates.
- Query Elmue firmware, MCU, clock, capabilities, serial number, and limits.
- Start/stop the bus, send frames, recover from Bus-Off, and blink the adapter LEDs.
- The last used adapter target and CAN/CAN-FD bus settings are saved in the browser. The top-bar **Connect/Disconnect** button reconnects with those settings and starts the live stream immediately.
- Record live traffic and inject timestamped markers; the top-bar **Rec** control is red.
- Windows-specific **Release COM Port** action for stale serial bridges.

### 4. DBC Editor & Discovery

- View all CAN IDs with decoded values and message statistics.
- Detect CRC-8 SAE-J1850 (`0x1D`) and AUTOSAR (`0x2F`) checksums and rolling counters.
- Inspect every byte/bit in an interactive 64-byte bit matrix.
- Test Motorola vs Intel byte order, signedness, scale, and offset.
- Plot candidate bits, create gauges, add signals to the DBC session, and export DBC files.

### 5. Tools

- **Battery Cell Map** — 96 HV cell voltages from `0x5A1`–`0x5F7` plus `0x5E0`; pack current defaults to `HV_Current_Cand`, and **Calculate Cell Resistance** reports the average ΔV/ΔI resistance in mΩ using configurable minimum absolute current and minimum ΔI thresholds, displaying each cell’s average resistance under its voltage.
- **CAN Log Replay** — transmit a saved log through a connected physical adapter, with speed and loop control.
- **DDT4all Diagnostics** — see below.
- **Keyboard Shortcuts** — bind keys to record, play/pause, and up to ten marker messages. Enabling shortcut mode displays a live cheat-sheet overlay with the current bindings and marker messages.

---

## Adapters

| Transport | Notes |
| :--- | :--- |
| **Virtual CANable 2.5** | Fully self-contained Classic CAN + CAN-FD simulator with virtual ECUs. Best for testing without hardware. |
| **Elmue SLCAN (Serial CDC)** | `/dev/ttyACM*` on Linux/macOS, `COM*` on Windows. The Windows build uses a built-in PowerShell/.NET `SerialPort` bridge. |
| **Elmue Candlelight (WinUSB/libusb)** | Optional; requires Python 3, `pyusb`, and `libusb`. Not bundled with the dependency-free Windows release. |

### SLCAN notes

- Linux: the user normally needs membership in the `dialout` group for `/dev/ttyACM*` access.
- Windows: use **Release COM Port** if a previous attempt or another serial tool is holding the port.
- The application does not switch the adapter's bus bitrate automatically. Configure the nominal/data bitrate in **Adapter Setup & Live**, then start the bus.
- CAN-FD must be enabled both in the adapter start configuration and in the DDT4all bus-protocol selector.

### Virtual ECUs

The Virtual transport attaches:

| ECU | Request → Response | Type |
| :--- | :--- | :--- |
| Body Control Module | `0x745 → 0x765` | 11-bit DDT4all |
| ESC / ABS | `0x18DA2DF1 → 0x18DAF12D` | 29-bit DDT4all |
| Battery Controller | `0x18DADBF1 → 0x18DAF1DB` | 29-bit DDT4all |
| Front Camera | `0x7DC → 0x7DD` | 11-bit DDT4all |
| Audio Amplifier | `0x782 → 0x7A2` | 11-bit DDT4all |
| HVAC | `0x18DA98F1 → 0x18DAF198` | 29-bit DDT4all |
| OBD-II ECM | `0x7E0 → 0x7E8` | SAE J1979 |

Virtual ECU scan results are marked **Virtual**. Use **Show non-matching ECUs** to see every DDT4all definition stored at the same address.

The virtual CAN traffic generator runs at a **2000 frame/s** target and emits 39 IDs, including vehicle/wheel speed, torque, brake/accelerator/steering, SoC, pack voltage, HV current, 96 cell voltages, DCDC values, motor speed, gear direction, HVAC, 12 V voltage, and a CAN-FD example frame.

---

## DDT4all Diagnostics

Open **Tools → DDT4all Diagnostics**. The view reads the supplied DDT4all database directly from:

```text
ecu_def/ecu.zip
```

`ecu.zip` is required for DDT4all diagnostics. It is intentionally excluded from git because of its size; place your copy in `ecu_def/ecu.zip`.

The view is split into three subviews:

1. **Connection & ECU Scan** — car/project, ECU, bus protocol, metadata, scan results, log.
2. **Layout** — original DDT4all layout rendering, categories/screens, polling, inputs, and buttons.
3. **Request Explorer** — searchable raw requests and decoded responses/writes.

Features:

- DDT4all car/project names and CAN ECU filtering.
- ECU scan across registered 11-bit and 29-bit request/response pairs, including identification by diagnostic version, supplier, software and version (`22 F1 A0/F1 8A/F1 94/F1 95`, with `10 C0`/`21 80` fallback). Multiple exact rows can occur where `ecu.zip` definitions share cumulative autoidents; the UI labels them `Exact (N)`.
- Session start with DDT4all presend commands and a server-side 2 s `TesterPresent` keepalive.
- Classic CAN and CAN-FD ISO-TP.
- Layout rendering with labels, images, display cells, units, write inputs, buttons, and confirmation for non-read-only services.
- Raw request explorer for ECUs with no layout screens.

See [`DDT4ALL.md`](DDT4ALL.md) for the full interface and API documentation.

---

## Recording, Markers, and Replay

- Record live frames to **BLF** by default, or `.candump` / `.asc`.
- BLF is binary for fast load/save and supports compressed containers.
- CAN-FD frames retain their FD/BRS/DLC metadata.
- Markers are embedded in BLF (global markers) and text recordings.
- The **Files & Metadata** tab can export the currently loaded trace and markers back to a text `.candump` file.
- Upload and workspace log loading accept `.blf`, `.asc`, `.candump`, and `.log`.
- Replay a saved log through a connected physical adapter from **Tools → CAN Log Replay**.
- Recordings, markers, and saved DBC files are written to the workspace directory.

---

## XCB DBC and Analysis

The repository includes:

| File | Purpose |
| :--- | :--- |
| [`megane-etech-xcb.dbc`](workspace/megane-etech-xcb.dbc) | XCB-specific DBC, including battery, climate, seat, steering, speed, torque, VIN, and E2E signals. |
| [`DOCUMENTATION.md`](DOCUMENTATION.md) | Reverse-engineering notes, marker analysis, signal scales, OVMS/Ariya cross-checks, gear-ratio validation, and open questions. |
| [`DDT4ALL.md`](DDT4ALL.md) | DDT4all integration, API, virtual ECUs, and limitations. |

The DBC currently contains **66 mapped messages**.

The traces live in the git-ignored `workspace/` folder. The XCB DBC in that folder is explicitly tracked. The standalone decoder remains in the parent:

```text
workspace/new.candump
workspace/older.candump
workspace/trace_20261207_164812.asc
workspace/easylink-all.dbc
workspace/megane-etech-xcb.dbc
../decode_xcb.py
```

`decode_xcb.py` automatically finds the DBC in `workspace/`. Example, from the project directory:

```bash
python3 ../decode_xcb.py workspace/new.candump --dbc workspace/megane-etech-xcb.dbc --signals --filter 0x5C2,0x611
```

The CAN analysis is community reverse engineering, not an official Renault document. Treat candidate signals and scales as provisional until verified on the vehicle.

---

## Project Structure

```text
xcb-can-studio/
├── server.js                 HTTP server and adapter/OBD/DDT4all APIs
├── launcher.js               portable launcher (server + browser)
├── package.json              no runtime dependencies
├── public/                   browser UI
│   ├── index.html
│   ├── app.js
│   ├── canEngine.js
│   ├── charts.js
│   ├── ddt4all.js
│   └── styles.css
├── lib/                      Node.js backend
│   ├── slcanAdapter.js
│   ├── candlelightAdapter.js
│   ├── virtualAdapter.js
│   ├── virtualBus.js
│   ├── recorder.js
│   ├── replayer.js
│   ├── obd/                  ISO-TP, UDS, OBD, virtual ECU
│   └── ddt4all/              ZIP reader, codec, catalog, service, virtual ECUs
├── test/                     54 Node tests
├── workspace/                traces, recordings, markers and the XCB DBC
│                             (traces ignored; DBC tracked)
├── ecu_def/ecu.zip           DDT4all database (user-provided, not in git)
├── release/                  portable Windows build assets
├── DOCUMENTATION.md          CAN analysis
└── DDT4ALL.md                DDT4all integration guide
```

---

## Tests

```bash
npm test
```

Current suite: **61 tests passing**, covering the bit-timing calculator, ZIP reader, DDT4all codec/catalog/service/API, identification matching, BLF read/write and recorder support, SLCAN feedback handling, and the virtual ECUs.

---

## Troubleshooting

### SLCAN: permission denied on Linux

```bash
sudo usermod -aG dialout "$USER"
# log out and back in
```

If ModemManager is holding the port:

```bash
sudo systemctl stop ModemManager
```

### SLCAN: COM port access denied on Windows

- Close other serial/CAN applications.
- Use **Adapter Setup & Live → Release COM Port**.
- Unplug/replug the adapter and retry.
- A previous failed attempt may have left a PowerShell serial bridge running.

### CAN-FD start fails with firmware feedback

- Disable **Enable CAN-FD** for a Classic CAN bus.
- Verify the adapter firmware supports the selected data bitrate.
- The start sequence now applies optional adapter flags individually, so unsupported flags are warnings rather than fatal errors.

### DDT4all scan finds no ECUs

- Start and stream the adapter first in **Adapter Setup & Live**.
- Use the same bus mode as the vehicle: Classic CAN vs CAN-FD.
- Check the selected car and ECU addressing.
- Some ECUs require the correct diagnostic session or are not present on the connected bus.

### Port already in use

The Windows launcher tries the next free port automatically. From source, set another port:

```bash
PORT=3457 npm start
```

---

## Security and Privacy

- The HTTP server binds to `127.0.0.1` only.
- No telemetry, cloud service, login, or external database is used.
- `ecu.zip` is read in place; it is not extracted.
- The app has no authentication. Do not expose the port to an untrusted network.

---

## Version

XCB CAN Studio **1.0.0**

Node.js requirement: **18+** from source. The Windows bundle includes Node.js 24.22.1.
