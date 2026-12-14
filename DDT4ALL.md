# DDT4all Diagnostic Interface (`xcb-can-studio`)

This document describes the DDT4all integration added to the **Tools → DDT4all Diagnostics** sub-tab of XCB CAN Studio.

The feature reads the DDT4all ECU database (`ecu_def/ecu.zip`) directly, renders its layout screens in the browser, and reads/writes the parameters through the existing OBD/UDS/ISO-TP stack documented in [`../ODB.md`](../ODB.md).

---

## 1. What it does

The DDT4all tool is split into three screen-efficient subviews:

| Subview | Contents |
| :--- | :--- |
| **Connection & ECU Scan** | Bus protocol, car/ECU selection, adapter/ECU metadata, ECU scan results and the diagnostic log. |
| **Layout** | Category/screen selection, refresh controls, zoom controls and the full-height DDT4all layout canvas. |
| **Request Explorer** | Full-width request list plus decoded response/write panel for the selected ECU. |

The **session status, Start / Connect, Stop Session and Backup ECU** controls stay visible in the subview bar across all three views.

- **Car/project selection** from the DDT4all `db.json` metadata and `lib/ddt4all/projects.json` names (e.g. `[XCB] - Renault Megane E-Tech (EV)`).
- **ECU selection** filtered to CAN ECUs for that car (KWP2000 / ISO8 / DoIP ECUs are listed only if they claim CAN; only CAN is executable by this view).
- **ECU scan**: probes every Classic CAN and 29-bit request/response pair registered for the selected car with UDS `TesterPresent`, then reads the Renault/UDS identification DIDs `22 F1 A0`, `22 F1 8A`, `22 F1 94` and `22 F1 95` (falling back to `10 C0` + `21 80`). The result is matched against the definition's `autoidents` in `ecu.zip` using pyren's weighted distance: numeric/hex fields compare by absolute value, text fields compare character-by-character with `?` wildcards, the diagnostic version is weighted ×1000, and definitions from other DDT4all projects are excluded unless they match exactly. Exact matches are labelled **Exact**; the closest non-exact candidate is labelled **~Approx** and its weighted distance is shown in the tooltip. A negative UDS response still counts as a found address. The scan can be stopped and uses a configurable per-address timeout.
- **Layout screen rendering** exactly from the `.json.layout` file in `ecu.zip`:
  - absolute-positioned labels, background labels and `::pic:` images from `graphics/`
  - display cells with units, scaling, signed/unsigned, big/little endian and value lists
  - write inputs (combo boxes for DDT4all value lists, text fields otherwise)
  - buttons (including `::BTN:` image buttons) with their `Send`/`Message`/`Delay` definitions
  - layout categories and screen selection
- **Live values** polled over the active adapter (Classic CAN or CAN-FD).
- **Backup ECU**: with an active diagnostic session, click **Backup ECU** to read all unique read-only requests from the selected ECU definition. The selection mirrors Pyren's `saveDump` filter: services `12`, `17`, `1A`, `21`, `22`, `23` plus `1902`; write requests are never sent. The run can be cancelled between batches. Results are saved in `workspace/ecu-backups/` as a detailed `.json` backup and a Pyren-compatible `request:response` `.txt` dump. Negative UDS responses with a raw PDU are kept in both; timeouts and transport errors without a response are recorded only in JSON. This is an ECU data snapshot, not a firmware flash or restore tool.
- **Layout value marker logging**: **Log values as marker** is off by default and is intentionally not persisted across page reloads. Enable it in the Layout toolbar to write all currently displayed value names and values to the active candump/ASC recording after every successful refresh. The marker label is machine-readable JSON prefixed with `DDT4ALL_JSON `; it includes the ECU address/name, layout screen, protocol and per-value `name`, `dataName`, `request`, `status`, `value`, `unit`, `rawHex` and `matchedList`. Markers are written to the active BLF, candump or ASC recording. The chart renders these markers as a short `DDT4ALL <screen> (<n> values)` label while the full JSON remains in the recording.
- **Writes/buttons** build the DDT4all `sentbytes` stream with the user's input values, send it, and decode the response.
- **Diagnostic session handling**:
  - sends the DDT4all `StartDiagnosticSession` request (or `10C0` as DDT4all's default)
  - runs a 2 s `TesterPresent` keepalive on the server while the session is active
  - applies screen `presend` commands when auto-refresh is off
- **Request Explorer** for ECUs whose DDT4all layout is empty (`screens: {}`) or for manually browsing any request:
  - search by request name or sent bytes
  - read/write inputs generated from `sendbyte_dataitems`
  - raw response PDU and decoded values
- **Safety confirmation** for non-read-only service IDs before a button or explorer write is sent.

---

## 2. CAN vs CAN-FD (no baud-rate switching)

The **Bus Protocol** selector has two choices:

| Option | ISO-TP settings used | Notes |
| :--- | :--- | :--- |
| **Classic CAN** | `fdf=false`, `txDl=8` | ISO 15765-2 over classic CAN. |
| **CAN-FD** | `fdf=true`, `brs=true`, `txDl=64` | ISO-TP CAN-FD, including extended single frames and multi-frame transfers. |

The adapter is expected to already be connected and streaming from **Adapter Setup & Live**. The DDT4all view **does not change bitrates or restart the bus**; it uses the bitrate and CAN/CAN-FD configuration that the adapter was started with.

If **CAN-FD** is selected but the adapter was started without a CAN-FD data bitrate, the view refuses to start a session and tells you to reconfigure the adapter.

---

## 3. How to use

1. Open **Adapter Setup & Live** and connect/start the adapter in the required bus mode and with the bus bitrate used by the vehicle's internal CAN.
2. Open **Tools → DDT4all Diagnostics**.
3. On **Connection & ECU Scan**, choose **Classic CAN** or **CAN-FD**.
4. Choose the **car/project**, then the **ECU**.
5. Optionally click **Scan ECUs** to probe all registered CAN address pairs and list responding ECUs. Use **Select** to load that ECU definition and jump to **Layout**.
6. Click **Start / Connect** in the persistent subview bar. The view sends the diagnostic session request and starts polling. Starting the DDT4all session also moves **Chart & Gauges** into the live CAN window, so raw DBC signals and newly injected markers scroll in the chart.
7. Open **Layout** and choose a **category** and **screen**. Use **Refresh Now** for a single update, or configure **Auto** and the poll interval. If you want to correlate DDT4all values with raw traffic, start a recording and enable **Log values as marker**; every successful refresh appends one JSON marker containing all displayed values. Example label content:
   ```text
   DDT4ALL_JSON {"schema":"xcb.ddt4all.layout-values","version":1,"source":"xcb-can-studio",
   "ecu":{"name":"C1A_HS_Run2_BCM_DDT_800","txId":"0x745","rxId":"0x765","protocol":"can"},
   "screen":"AftersalesAlarm - Calibration","values":[{"name":"ALARM_DELAYED_TM_TP",
   "dataName":"ALARM_DELAYED_TM_TP","request":"ReadData.ALARM","status":"ok","value":"579.26",
   "unit":"s","rawHex":"...","matchedList":null}]}
   ```
8. For write screens, edit the inputs and click the layout's **Send** button. Non-read-only services ask for confirmation.
9. Open **Request Explorer** for raw request access; **Change ECU** returns to Connection & ECU Scan.
10. Click **Backup ECU** in the session bar to read all unique read-only requests for the selected ECU. Confirm the request count; the same button cancels a running backup. Completed runs save JSON and Pyren-style `.txt` dumps under `workspace/ecu-backups/`, with download links in the toolbar.
11. **Stop Session** stops polling and the server-side tester-present keepalive.

> The virtual adapter emulates DDT4all requests and identification DIDs, so it can be used to explore the database, layouts and version scan without hardware. Real ECUs should still be used for validation of live values/writes.

---

## 4. Architecture

```text
ecu_def/ecu.zip
   │
   ├── db.json                  ──► lib/ddt4all/catalog.js ──► cars / ECUs / screens
   ├── <ECU>.json               ──► request + data definitions
   ├── <ECU>.json.layout        ──► layout screens
   └── graphics/**.gif          ──► /api/ddt4all/graphic
                                           │
public/ddt4all.js  ◄── JSON APIs ──────────┘
   │
   └── /api/ddt4all/read|execute|session
             │
             ▼
        lib/ddt4all/service.js
             │  (serialized request queue + tester-present timer)
             ▼
   lib/obd/obdInterface.js  →  lib/obd/uds.js  →  lib/obd/isotp.js
             │
             ▼
   SlcanAdapter / CandlelightAdapter / VirtualAdapter
```

### Files

| File | Purpose |
| :--- | :--- |
| `lib/ddt4all/zipArchive.js` | Dependency-free ZIP reader (STORED/DEFLATE, ZIP64) that reads entries without extracting the 2.7 GB database. |
| `lib/ddt4all/ecuData.js` | Bit-exact JS port of DDT4all's `EcuData.getDisplayValue` / `setValue` (endianness, bit offsets, scaling, signedness, lists, ASCII, Python-compatible `%.Nf` rounding). |
| `lib/ddt4all/catalog.js` | `db.json` / project names / ECU metadata / layout index / screen-specific request subsets / request explorer / graphics. |
| `lib/ddt4all/service.js` | Serialized diagnostic request execution, session start/stop, tester-present keepalive, ECU identification (version/supplier/soft/version DIDs), error/NRC mapping. |
| `lib/ddt4all/ecuIdentity.js` | DDT4all-compatible identification parsing and pyren-style weighted `autoidents` matching, including `?` wildcards and project filtering. |
| `lib/ddt4all/virtualEcus.js` | DDT4all-aware virtual ECU responder: synthetic values, identification DIDs from the definition's newest (last) `autoident`, write/read state reflection and the standard OBD-II ECM. |
| `lib/virtualBus.js` | In-process host ↔ virtual-ECU bus used by the Virtual adapter. |
| `lib/ddt4all/projects.json` | Derived `project code → friendly car name` mapping from DDT4all's `projects.json` (184 entries). |
| `lib/ddt4all/addressing.json` | Derived DDT4all project addressing maps (`dnat`/`snat`/`dnat_ext`/`snat_ext`) used to build ECU scan targets without reading every ECU definition. |
| `public/ddt4all.js` | Browser layout renderer, polling, input/button handling and request explorer. |
| `server.js` | `/api/ddt4all/*` endpoints and adapter `fdEnabled`/`busConfig` reporting. |
| `test/ddt4all-*.test.js` | ZIP, codec (Python-generated fixtures), catalog, service (virtual ISO-TP ECU) and HTTP API tests. |

---

## 5. HTTP API

| Method & Path | Description |
| :--- | :--- |
| `GET /api/ddt4all/status` | Database status, active adapter state, current server session. |
| `GET /api/ddt4all/cars` | Cars/projects with at least one CAN ECU. |
| `GET /api/ddt4all/ecus?car=XCB` | CAN ECUs for a car. |
| `GET /api/ddt4all/scan-targets?car=XCB` | Unique CAN request/response pairs (11-bit and 29-bit) plus the ECU definitions registered at each address. |
| `POST /api/ddt4all/scan-probe` | `{ txId, rxId, ext, protocol, timeoutMs }` — probe one pair with TesterPresent. |
| `POST /api/ddt4all/scan-identify` | `{ txId, rxId, ext, protocol, timeoutMs, hrefs[], project }` — read the ECU identification DIDs, fall back to `10 C0`/`21 80`, and match the result against the supplied DDT4all definitions. Returns `identity`, `identification` diagnostics and per-`href` `matches` (`exact`, `approximate`, `none`) with a weighted `matchScore`. |
| `GET /api/ddt4all/ecu?href=...` | ECU metadata, layout index, session command, request/data counts. |
| `GET /api/ddt4all/screen?href=...&name=...` | One layout screen plus only the requests/data it references. |
| `GET /api/ddt4all/requests?href=...&search=&offset=&limit=` | Request Explorer page. |
| `GET /api/ddt4all/request?href=...&name=...` | One request with its input/receive data definitions. |
| `GET /api/ddt4all/graphic?name=multimedia/foo` | GIF/PNG/JPEG from `graphics/` in `ecu.zip`. |
| `POST /api/ddt4all/session` | `{ action:"start"\|"stop", href, protocol:"can"\|"canfd" }`. |
| `GET /api/ddt4all/backup-plan?href=...` | Unique read-only request list for the ECU, filtered like Pyren's `saveDump`. |
| `POST /api/ddt4all/read` | `{ href, requests:[...], protocol, timeoutMs? }` — sends each request and decodes the response. Backup uses a short per-request timeout. |
| `POST /api/ddt4all/backup-save` | `{ baseName, json, pyren }` — writes the JSON backup and Pyren text dump under `workspace/ecu-backups/`. |
| `GET /api/ddt4all/backup-file?name=...` | Download a saved `.json` or `.txt` ECU backup. |
| `POST /api/ddt4all/execute` | `{ href, requests:[{name,values,delayMs}], protocol }` — applies write values, sends, decodes. |

All responses are JSON (gzip-compressed when the client supports it) except the graphic endpoint.

### Example

```bash
# Render the ABS/ESC "Status and monitoring data" screen definition
curl "http://127.0.0.1:3456/api/ddt4all/screen?href=ESC_X82___UDS___V1_9_20200730T164824.json&name=21%20-%20Status%20and%20monitoring%20data"

# Read one DDT4all request over the active adapter
curl -X POST http://127.0.0.1:3456/api/ddt4all/read \
  -H "Content-Type: application/json" \
  -d '{"href":"ESC_X82___UDS___V1_9_20200730T164824.json","requests":["DataRead.Vehicle speed"],"protocol":"can"}'
```

---

## 6. DDT4all fidelity notes

The codec was validated against the original Python implementation using 700 randomized decode cases, 500 randomized encode cases and 150 value-list request builds. Key details matched:

- big/little endian selection (ECU-wide plus per-`DataItem` override)
- bit offsets and non-byte-aligned fields up to 64 bits
- `bytesascii`, `scaled`, `signed`, `lists`, `step`, `offset`, `divideby`, `format`
- DDT4all's non-scaled fallback returns the raw hex string (not the signed value)
- Python `"%.Nf"` round-half-to-even fixed-point formatting
- `setValue`'s three-step little-endian write algorithm
- request `sentbytes` + `sendbyte_dataitems` value substitution, including list labels

---

## 7. Virtual ECUs on the Virtual adapter

When the **Virtual** transport is connected, XCB CAN Studio automatically attaches a set of emulated ECUs to the virtual bus:

| Emulated ECU | Request → Response | Type |
| :--- | :--- | :--- |
| Body Control Module (`C1A_HS_Run2_BCM_DDT_800`) | `0x745 → 0x765` | 11-bit DDT4all |
| ESC / ABS (`ESC_HEVx_C1A_HS_UDS_V2.5`) | `0x18DA2DF1 → 0x18DAF12D` | 29-bit DDT4all |
| Battery Controller (`RBMS_MCPU_EV2020_2000CL_V1.6`) | `0x18DADBF1 → 0x18DAF1DB` | 29-bit DDT4all |
| Front Camera (`FrontCamera_SUV_SW7p2_V3`) | `0x7DC → 0x7DD` | 11-bit DDT4all |
| Audio Amplifier (`A_IVI2_Audio_Amplifier_v1.3`) | `0x782 → 0x7A2` | 11-bit DDT4all |
| HVAC (`C1AHSEVO_HPCU_UDS_v5`) | `0x18DA98F1 → 0x18DAF198` | 29-bit DDT4all |
| OBD-II ECM | `0x7E0 → 0x7E8` | Standard SAE J1979 |

The DDT4all virtual ECUs are generated from the definitions in the installed `ecu.zip`:

- every DDT4all request in the definition is answered;
- read values are synthesized from the data-item type (lists, scaling, ASCII, bit width) and change over time;
- writes are captured and reflected by subsequent reads of the same data item;
- TesterPresent, diagnostic session, ECU reset, clear/read DTC, multi-frame requests and CAN-FD requests are handled;
- the standard OBD-II ECM answers VIN, supported PIDs, speed, voltage and DTC requests.

### Using them

1. Open **Adapter Setup & Live → Virtual CANable 2.5 Simulator** and connect/start the adapter in **Normal** mode.
2. Open **Tools → DDT4all Diagnostics → Connection & ECU Scan**. The adapter metadata lists the attached virtual ECUs.
3. Click **Scan ECUs**. The six virtual address pairs respond and their matching ECU rows carry a **Virtual** badge.
   The virtual ECU reports the **newest (last) autoident** of its definition. This normally yields one exact match, but shared/cumulative autoidents in `ecu.zip` can still produce several exact definitions at one address. Weighted matching may also select the closest non-exact definition when an exact one does not exist. The scan shows only the closest match per address; click **Exact** or **~Approx** under **Fit** to expand every other DDT4all version stored at that address and choose one manually.
4. Select a **Virtual** result to load that ECU definition and open **Layout**. Start the session and the layout values update from the emulated ECU.

> Only the exact ECU definitions listed above are fully emulated. Other variants stored at the same address can be selected, but the virtual ECU may not understand their request bytes. Prefer the row marked **Virtual**. The virtual bus must be in Normal or loopback mode; Silent mode blocks transmissions.

## 8. Limitations

- Only ECUs whose `obd.protocol` is `CAN` are executable. KWP2000, ISO8 and DoIP definitions are excluded from the car/ECU lists.
- No baud-rate or bus-mode switching is performed by this view (the adapter's active configuration is used).
- DDT4all's `shiftbytescount` special handling for some DTC screens is not reproduced; normal request/response layouts are.
- A DDT4all layout with no screens falls back to the Request Explorer rather than an empty canvas.
- `ecu.zip` is read in place; no files are extracted to disk.
- **Backup ECU** is a diagnostic read-only data dump. It does not read or restore ECU firmware/flash memory, and the saved Pyren `.txt` is a response cache, not a flashing image.
- ECU version matching depends on the definition's `autoidents`. Definitions with no `autoidents` can only be shown as **Unverified** after an address response; the scan cannot prove that they fit. Matching follows pyren's `ecuSearch` weighting, so an ECU with a known supplier/soft/version pattern will normally get a closest candidate rather than a `No match` result.
- KWP2000/ISO8/DoIP ECUs are outside this UI's executable path and are not version-matched here.
- The scan shows every exact `autoidents` match at an address; when there is no exact match it shows the closest non-exact candidate. Multiple exact rows are expected when several definition files declare the same or cumulative software versions. For example, the three `FrontCamera_SUV_SW7p2` files contain the same autoidents, and the later audio/RBMS/ESC files repeat earlier versions in their lists. DDT4all itself stops at its first exact match, which hides the ambiguity rather than resolving it. A `~Approx` result is a ranked suggestion, not proof that the definition fits the ECU.

---

## 9. Tests

```bash
cd xcb-can-studio
npm test
```

The suite covers the ZIP reader, the Python-compatible bit-field codec, catalog/layout indexing, read-only ECU backup plans and backup file saving/downloads, ECU scan-target generation, Classic CAN + CAN-FD reads/probes, the DDT4all virtual ECU set (including write/read reflection and the standard OBD-II ECM), 29-bit addressing, NRC errors, session keepalive and the HTTP API.
