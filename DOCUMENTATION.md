# Megane E-Tech (XCB) Multimedia CAN Bus Analysis & Decoder Guide

This directory contains the XCB analysis documentation; the DBC definition lives in `workspace/megane-etech-xcb.dbc`. The zero-dependency `decode_xcb.py` remains in the parent workspace (`../`); the raw CAN captures are in `workspace/` and are intentionally git-ignored because of their size; the XCB DBC in that folder is tracked. The long `new.candump` drive also contains 25 user markers for HVAC, steering and heated-seat changes, which confirmed several previously unconfirmed signals.

---

## Files in This Project

| File | Description |
| :--- | :--- |
| `workspace/trace_20261207_164812.asc` | Vector ASC v8.5.0 trace (`12.555 s`, `24,578` standard 11-bit `Rx` frames, `267` unique CAN IDs, ~`1,958 frames/s`). Note: the `Mon Dec 07 2026` header timestamp comes from the logging tool clock, not the vehicle. |
| `workspace/new.candump` | 734 s / 1,540,556-frame drive capture (`297` IDs) with 25 markers: temp up/down, steer left/right, fan up/down, HVAC Auto, and heated-seat levels. Used to confirm the climate/seat signals below. |
| `workspace/easylink-all.dbc` | Reference DBC from the older Renault Easylink CSM telegram table (`265` messages, all raw `scale=1, offset=0`, no units/`VAL_`). |
| `workspace/megane-etech-xcb.dbc` | New XCB-specific Vector DBC with verified/candidate scalings, units, E2E CRC/counter fields, and reassigned LBC battery cell frames (`62` mapped messages covering confirmed & candidate XCB signals). |
| `../decode_xcb.py` | Pure Python 3 (stdlib-only) decoder supporting Vector `.asc` and Linux `candump` logs, DBC decoding, E2E CRC-8 verification, filtering, CSV export, and JSON export. |
| `DOCUMENTATION.md` | This document (inside `xcb-can-studio/`). |

---

## 1. Key Findings: `easylink-all.dbc` vs. Megane E-Tech (XCB)

Out of **`267` unique CAN IDs** on the XCB multimedia CAN bus:
* **`99` IDs** exist in `easylink-all.dbc` (`33` exact DLC match, `51` trace DLC > DBC DLC, `15` trace DLC < DBC DLC).
* **`168` IDs** are absent from `easylink-all.dbc`.

Three major architectural differences explain why `easylink-all.dbc` cannot be used blindly on XCB:
1. **AUTOSAR-style E2E Protection added**: Many 100 Hz / 50 Hz / 10 Hz / 2 Hz / 1 Hz frames now include a **CRC-8 SAE-J1850 (`poly = 0x1D`)** checksum and a **4-bit rolling Alive Counter (`0x0–0xF`)**, increasing DLC (often to 8 bytes) or shifting payload fields (e.g., `0x439` `DistanceTotalizer` sits in bytes 1–4 rather than bytes 4–7).
2. **Reassigned `0x5xx` IDs**: Several IDs labeled as brake/FAP/ADAS in `easylink-all.dbc` (`0x5D7`, `0x5EA`, `0x5ED`, `0x5F1`) were reassigned on Megane E-Tech to the **LBC (Lithium Battery Controller) 96-cell voltage matrix**.
3. **Different bit widths / scalings**: `easylink-all.dbc` defines every signal with `(1, 0)` scaling and often uses 7-bit fields where XCB uses 8-bit fields (e.g., `0x6DB` SOH is 8-bit `0.5%/bit`, not 7-bit). Where signals do match, the `S7_` and `S8_` slots (Sweet400) in `easylink-all.dbc` are the closest match.

---

## 2. Decoded Signal Reference

### A. Confirmed & Cross-Verified HV Battery Signals

#### 96 Individual Cell Voltages (`20` frames every `3.0 s`)
The BMS broadcasts **96 series cell voltages** every `3.0 s` across `19` 8-byte frames (`5` cells/frame, trailing nibble `0xF`) plus `1` 2-byte frame (`0x5E0`, `1` cell, trailing nibble `0x0`).
* **Encoding**: 12-bit unsigned big-endian (`@0+`), `scale = 0.001 V`, `offset = +2.0 V` (`V = raw * 0.001 + 2.0`).
* **Reference trace values**: `3.701 V` – `3.708 V` (raw `1701–1708`), spread **`7.0 mV`**, mean **`3.7065 V`**, sum **`355.82 V`**.

| TX Order | CAN ID | Cells | Sample Raw Hex |
| :--- | :--- | :--- | :--- |
| 1 | `0x5F7` | Cells 01–05 | `6a 56 a8 6a 96 a8 6a 8f` |
| 2 | `0x5F4` | Cells 06–10 | `6a 76 a8 6a 76 a9 6a 8f` |
| 3 | `0x5F2` | Cells 11–15 | `6a 96 a7 6a a6 ab 6a bf` |
| 4 | `0x5F1` | Cells 16–20 | `6a b6 aa 6a b6 ab 6a bf` |
| 5 | `0x5F0` | Cells 21–25 | `6a b6 ab 6a b6 aa 6a 9f` |
| 6 | `0x5ED` | Cells 26–30 | `6a a6 aa 6a b6 a9 6a 9f` |
| 7 | `0x5EA` | Cells 31–35 | `6a a6 aa 6a b6 ab 6a bf` |
| 8 | `0x5D9` | Cells 36–40 | `6a a6 aa 6a b6 ab 6a af` |
| 9 | `0x5D7` | Cells 41–45 | `6a a6 ac 6a b6 ab 6a bf` |
| 10 | `0x5D6` | Cells 46–50 | `6a b6 ab 6a a6 a9 6a bf` |
| 11 | `0x5CC` | Cells 51–55 | `6a a6 ab 6a a6 ab 6a bf` |
| 12 | `0x5CB` | Cells 56–60 | `6a a6 aa 6a b6 ac 6a af` |
| 13 | `0x5C9` | Cells 61–65 | `6a 96 a9 6a b6 ab 6a af` |
| 14 | `0x5B7` | Cells 66–70 | `6a b6 ab 6a b6 aa 6a cf` |
| 15 | `0x5B5` | Cells 71–75 | `6a a6 ab 6a a6 aa 6a cf` |
| 16 | `0x5B4` | Cells 76–80 | `6a c6 aa 6a b6 ab 6a bf` |
| 17 | `0x5AC` | Cells 81–85 | `6a c6 ac 6a c6 ab 6a cf` |
| 18 | `0x5AD` | Cells 86–90 | `6a c6 ac 6a c6 ab 6a bf` |
| 19 | `0x5A1` | Cells 91–95 | `6a c6 ab 6a b6 ab 6a bf` |
| 20 | `0x5E0` | Cell 96 | `6a a0` |

*(Note: `0x5E0` is transmitted right after `0x5F7` in timing order; `megane-etech-xcb.dbc` maps `0x5F7`→`0x5A1` sequentially as `Cell_01..Cell_95` and `0x5E0` as `Cell_96`.)*

#### Pack Summary, SoC, SOH, Temperatures & Energy

| CAN ID | Rate | Signal(s) | Bit Pos (BE) | Scale / Offset | Observed Value | Confidence |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `0x075` | 100 Hz | `EstimatedPWTWheelTorque_Raw` | `23\|12@0-` | raw signed 12-bit | `-1930 .. +1576` | Correlation `r=0.96` with acceleration; scale provisional |
| `0x429` | 10 Hz | `HV_SoC`, `TotalDrivePowerPct` | `14\|7@0+`, `55\|8@0+` | SoC `0.5,0`; power `(raw − 100) %` | SoC `45 %`; power `−75 … +18 %` | Power gauge; full = 100 % inferred at 70 km/h |
| `0x616` | 2 Hz | `HV_SoC_Mirror616` | `7\|8@0+` | `0.5, 0` (%) | `45.0 %` (`0x5A`) | **Confirmed** |
| `0x5F6` | 0.33 Hz | `HV_SoC_Mirror5F6` | `23\|8@0+` | `0.5, 0` (%) | `45.0 %` (`0x5A`) | **Confirmed** |
| `0x6DB` | 0.33 Hz | `HV_BatterySOH` | `23\|8@0+` | `0.5, 0` (%) | `94.0 %` (`0xBC`) | **Confirmed** |
| `0x6C9` | 1 Hz | `HV_PackVoltage` | `39\|16@0+` | `0.1, 0` (V) | `348.4 -> 360.7 V` (sags under load) | **Confirmed** (matches 96-cell sum) |
| `0x6C9` | 1 Hz | `BattTemp_Min` / `Max` | `7\|8`, `23\|8` | `0.5, -40` (°C) | `11.5 °C` / `12.5 °C` | **Confirmed** (`0x67`, `0x69`) |
| `0x5DC` | 0.33 Hz | `BattModTemp_1..8` | `7\|8`..`63\|8` | `0.5, -40` (°C) | `11.5 °C` (7x), `12.5 °C` (1x → `11.5`) | **Confirmed** |
| `0x66F` | 0.33 Hz+ | `HV_RemainingEnergy_Cand` | `7\|16@0+` | `0.001, 0` (kWh) | `23.369 -> 23.368 kWh` | Strong candidate (1 Wh drop under idle load) |

---

### B. Vehicle, Chassis, Body & Climate Signals

| CAN ID | Rate | Signal(s) | Bit Pos (BE) | Scale / Offset | Observed Value | Confidence |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `0x289` | 50 Hz | `WheelSpeedRL/RR`, `VehicleSpeedA3` | `23\|16`, `39\|16`, `55\|16` | `0.01, 0` (km/h) | `VehicleSpeedA3` max `46.68 km/h`; wheel raw ~`87.6` | Vehicle speed confirmed; wheel scaling provisional |
| `0x28A` | 50 Hz | `WheelSpeedFR/FL`, `VehicleSpeed` | `7\|16`, `23\|16`, `39\|16` | `0.01, 0` (km/h) | `VehicleSpeed` max `46.82 km/h`; wheel raw ~`87.8` | Vehicle speed confirmed; wheel scaling provisional |
| `0x439` | 10 Hz | `DistanceTotalizer` | `15\|28@0+` | `0.01, 0` (km) | `47097.87 km` | DBC shifted (needs car check) |
| `0x451` | 10 Hz | `ParkingBrakeStatus` | `33\|2@0+` | enum | `2` (`Engaged`) | DBC + E2E verified |
| `0x453` | 10–30 Hz | `BatteryVoltage_12V` | `31\|8@0+` | `0.1, 0` (V) | `12.5 V` (`0x7D`) | DBC + E2E verified |
| `0x5BA` | 2 Hz | `TirePressure_FL/FR/RL/RR` | `7\|8`..`31\|8` | `0.03, 0` (bar) | `2.37, 2.31, 2.25, 2.25 bar` | DBC verified (`30 mbar/bit`) |
| `0x53B` | 1 Hz | `Time_Hour`, `Minute`, `Second`, `Date_Day/Month`, `Time_Year` | `7\|5`, `15\|6`, `29\|6`, `47\|5`, `39\|4`, `23\|10` | time/date fields | `19:10:22 10.12.2026` | Confirmed by Easylink waker TIME_R1 |
| `0x3C7` | 10 Hz | `IVI_RefuseToSleep`, display/audio availability, GPS reliability/satellites | `7\|2`, `1\|2`, `5\|2`, `14\|1`, `31\|7`, `55\|7` | enums / counts | refuse `2`, display `1`, GPS `17–21` sats | Confirmed by Easylink waker IVI status |
| `0x5C2` | 1 Hz | `ClimLeft/RightTempSetpoint`, `ClimBlowerPct`, `ClimMode`, `ClimTargetTemp`, `CabinTempCurrent` | `7\|8`, `15\|8`, `31\|4`, `27\|4`, `47\|8`, `63\|8` | `0.5/bit` setpoints, `12.5 %/bit` blower, mode, `0.5, -40` cabin | `22.0/22.5 °C`, blower `25–62.5 %`, `2=Auto/8=Manual`, cabin `16 → 28 °C` | Confirmed by markers + OVMS Zoe Ph2 |
| `0x43E` | 2 Hz | `HVAC_CompressorPower_W`, `HVAC_PTCpower_W` | `15\|7@0+`, `21\|6@0+` | `50 W/bit`, `250 W/bit` | compressor `500–3800 W`; PTC `250–6250 W` | OVMS + Ariya OBD scales |
| `0x625` | 1 Hz | `HV_MaxChargePower_kW`, `BMS_OperatingType` | `35\|12@0+`, `39\|4@0+` | `0.1, 0` kW; enum | `86.8 kW`; `5 = Driving` | OVMS Zoe Ph2 V-CAN |
| `0x69F` | 1 Hz | `VehicleID_Raw` (VIN anti-theft seed) | `7\|32@0+` | raw 4-byte | `84 86 07 9F` | Confirmed VIN formula |
| `0x611` | 1 Hz | `HeatedSeatLeftLevel`, `HeatedSeatRightLevel` | `31\|4`, `27\|4` | `1, -1` / `0.5, -1` | `0–3` each | Confirmed with markers 18–25 |
| `0x0B4` | 100 Hz | `LongAccel_Ch1/2`, `LatAccel_Ch1/2` | `23\|12`, `27\|12`, `47\|12`, `51\|12` | raw | `~2031` / `~1942–1956` | DBC + E2E verified |
| `0x61C` | 0.33 Hz | `ExteriorTemp_Cand` | `15\|8@0+` | `1, -40` (°C) | `5 °C` (`0x2D`) | Confirmed by Ariya 744 4008 scale |
| `0x668` | 1 Hz | `ClimSetpoint_Cand` | `25\|7@0+` | `0.5, -40` (°C) | `22.0 °C` (`124`) | Candidate (matches 22 °C HVAC) |
| `0x5A3` | 2 Hz | `AvgConsZEV_Cand8` / `Cand9` | `22\|8` / `22\|9` | `0.1` / `0.05` (kWh/100km) | `18.5 kWh/100km` | Candidate (matches ~18.5) |
| `0x564` | 2 Hz | `TripAvgCons_Cand188` | `31\|11@0+` | `0.1, 0` (kWh/100km) | `18.8 kWh/100km` | Candidate |
| `0x654` | 0.33 Hz | `VehicleAutonomy_Cand` | `55\|16@0+` | `0.5, 0` (km) | `173.0 km` (`0x015A`) | Candidate |

---

## 3. E2E Protection (CRC-8 SAE-J1850)

The following `16` CAN IDs were verified to pass **100%** against **CRC-8 SAE-J1850** (`poly = 0x1D`, `init = 0xFF`, `xorout = 0xFF ^ data_id_xor`) over all remaining payload bytes:

| CAN ID | CRC Byte | Counter Location | `data_id_xor` |
| :--- | :--- | :--- | :--- |
| `0x074` | Byte 0 | Byte 1 `[7:4]` | `0xFF` |
| `0x075` | Byte 0 | Byte 1 `[7:4]` | `0xA0` |
| `0x0AB` | Byte 0 | Byte 1 `[7:4]` | `0xC6` |
| `0x0B4` | Byte 0 | Byte 1 `[7:4]` | `0x1D` |
| `0x202` | Byte 7 | Byte 6 `[3:0]` | `0x02` |
| `0x289` | Byte 0 | Byte 1 `[7:4]` | `0x9D` |
| `0x28A` | Byte 7 | Byte 6 `[3:0]` | `0x7C` |
| `0x434` | Byte 0 | Byte 1 `[7:4]` | `0x28` |
| `0x451` | Byte 1 | Byte 0 `[3:0]` | `0x67` |
| `0x453` | Byte 0 | Byte 1 `[7:4]` | `0xD9` |
| `0x455` | Byte 0 | Byte 1 `[7:4]` | `0x06` |
| `0x474` | Byte 0 | Byte 1 `[7:4]` | `0x76` |
| `0x477` | Byte 0 | Byte 1 `[7:4]` | `0x97` |
| `0x47A` | Byte 0 | Byte 1 `[7:4]` | `0x6B` |
| `0x5D0` | Byte 0 | Byte 1 `[7:4]` | `0xE1` |
| `0x5E4` | Byte 0 | Byte 1 `[7:4]` | `0x36` |

*(An additional 12 frames — `0x12F`, `0x216`, `0x3A6`, `0x3C2`, `0x422`, `0x44C`, `0x44D`, `0x45F`, `0x47E`, `0x560`, `0x66D`, `0x6DA` — share the same Byte 0 checksum + Byte 1 4-bit counter layout using a different CRC polynomial/seed.)*

---

## 4. How to Use `decode_xcb.py`

`../decode_xcb.py` requires **Python 3.8+** and **no external packages** (`cantools` / `python-can` are not needed). It finds `workspace/megane-etech-xcb.dbc` automatically, even when launched from the parent workspace.

### Print full summary + 96-cell voltage map
```bash
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc
```

### Verify E2E CRC-8 checksums (and omit the 96-cell grid)
```bash
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --verify-e2e --no-cells
```

### Inspect min/max/first/last values for all mapped DBC messages
```bash
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --signals
```

### Filter specific CAN IDs or message names
```bash
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --filter 0x429,0x6C9,0x6DB,0x5BA
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --filter LBC
```

### Export decoded signal samples to CSV or JSON
```bash
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --csv decoded.csv
python3 ../decode_xcb.py workspace/trace_20261207_164812.asc --json summary.json
```

### Use with a different DBC or Linux `candump` log
```bash
python3 ../decode_xcb.py workspace/my_candump.log --dbc workspace/megane-etech-xcb.dbc
```

---

## 5. XCB CAN Studio (Node.js GUI App)

A zero-dependency Node.js web GUI is included in `xcb-can-studio/`:

```bash
cd xcb-can-studio
npm start
# Open http://127.0.0.1:3456 in your browser (or set PORT=8080 npm start)
```

### Features
* **Trace & DBC Loading**: Auto-loads workspace `.asc` / `.candump` / `.dbc` files, including the tracked XCB DBC (`workspace/megane-etech-xcb.dbc`) or accepts uploaded logs (Classic CAN & CAN-FD) and `.dbc` files, with instant DBC switching.
* **CANable 2.5 Adapter Interface (`Adapter Setup & Live` tab — Windows & Linux)**:
  * **Elmue SLCAN (Serial CDC)**: Pure Node.js driver supporting `/dev/ttyACM*` (Linux/macOS) and `COM*` (Windows PowerShell `.NET SerialPort` bridge) with `V` firmware/MCU/clock/limits status, `*Boot0:?`, `s`/`y` exact bit-timing, `MFEDS` feedback/errors, `MR`/`Mr` 120 Ω termination, `MI`/`Mi` LED blink, `L` busload, and Classic CAN + CAN-FD (`t`/`T`/`r`/`R`/`d`/`D`/`b`/`B`).
  * **Elmue Candlelight (USB WinUSB/libusb)**: Ported from Elmue's Python reference (`xcb-can-studio/lib/elmue_py/` + `candlelight_bridge.py`), using WinUSB on Windows and `libusb-1.0` on Linux (`ELM_DevFlagProtocolElmue | ELM_DevFlagSendUsbBlobs`, `ELM_ReqGetBoardInfo`, `GS_ReqGetCapabilitiesFD`, `ELM_ReqSetBusLoadReport`, `MKB_ReqRecoverBusOff`, Classic CAN & CAN-FD up to 64 bytes).
  * **Virtual CANable 2.5 Simulator**: Built-in Classic CAN + 64-byte CAN-FD generator for testing without hardware, plus six DDT4all-aware virtual ECUs (BCM, ESC/ABS, BMS, front camera, audio amplifier, HVAC) and a standard OBD-II ECM that answer diagnostic scans, reads, writes and CAN-FD requests.
  * **Live Stream & Dump Recording**: Stream live frames straight onto the Chart, Gauges, Discovery Bit Matrix (up to 64 bytes / 512 bits), and 96-Cell Map via Server-Sent Events (`/api/live/stream`), send Classic/CAN-FD frames, and record live traffic to `.candump` (`##flags` for FD) or `.asc` (`CANFD`) files in the workspace.
* **Live Stream Simulator (`Chart & Gauges` tab)**: Play/pause/loop/scrub through loaded logs with a user-settable **Timebase** (`0.1x` – `10x` or custom multiplier) and sliding chart window (`2s`, `5s`, `10s`, `Full`). Click `+Graph` or `+Gauge` on any signal to plot it on the multi-signal chart (with optional `0–100%` normalization) or add customizable radial SVG gauges.
* **Unknown & E2E Discovery Workbench (`Unknown & E2E Discovery` tab)**:
  * Automatically detects **CRC-8 SAE-J1850 (`poly=0x1D`)** / **AUTOSAR (`0x2F`)** checksums, `data_id_xor` constants, and **4-bit rolling Alive Counters**, color-coding `CRC`, `CTR`, and varying payload bytes.
  * Interactive **Bit Matrix (8–64 bytes)**: click or `Shift+Click` bits, test Motorola (`@0`) vs. Intel (`@1`), signedness, scale, and offset with live Min/Max/Mean/Unique stats and sparkline preview, then **Plot on Graph**, **Add as Gauge**, or **Save to DBC Session** and **Export DBC**.
* **96-Cell Battery Map (`96-Cell Battery Map` tab)**: Live heatmap of all 96 HV cell voltages (`0x5A1`–`0x5F7` + `0x5E0`) synchronized with playback or live hardware streaming.
* **DDT4all Diagnostics (`Tools` → `DDT4all Diagnostics`)**: Three subviews (Connection & ECU Scan, Layout, Request Explorer) read the supplied `xcb-can-studio/ecu_def/ecu.zip` in place, list DDT4all cars/projects and CAN ECUs, render the original DDT4all layout screens (labels, images, displays, inputs, buttons), scan all registered Classic CAN/29-bit address pairs for responding ECUs, and read/write their parameters over the active Classic CAN or CAN-FD OBD/UDS/ISO-TP interface. Includes a diagnostic session + tester-present keepalive, screen presend commands, and a searchable Request Explorer for ECUs with an empty layout. See [`xcb-can-studio/DDT4ALL.md`](xcb-can-studio/DDT4ALL.md).

---

## 6. Cross-Reference: `workspace/older.candump` + `workspace/history.csv` + `workspace/trace_20261207_164812.asc`

Comparing `workspace/older.candump` (`2026-12-07T14:36:30Z–14:36:52Z`, `22.675 s`, `47,019` frames, `271` IDs) against `workspace/history.csv` (Home Assistant Renault cloud export) and `workspace/trace_20261207_164812.asc` (recorded after the ~6.68 km drive around `15:07–15:50Z`) confirms exact physical meanings and scalings for several signals:

| Metric | `workspace/older.candump` (`14:36:30Z`) | `workspace/history.csv` | `workspace/trace_20261207_164812.asc` | CAN Source |
| :--- | :--- | :--- | :--- | :--- |
| **Odometer** | `47,091.19 km` | `47,091 km` (`14:00Z`) -> `47,098 km` (`15:07Z`) | `47,097.87 km` | `0x439` `DistanceTotalizer` (`15\|28@0+ * 0.01`) |
| **HV SoC** | `47.0 %` (`0x5E`) | `47%` (`14:00Z`) -> `45%` (`15:07Z`) | `45.0 %` (`0x5A`) | `0x429` (`14\|7@0+ * 0.5`), `0x5F6` (`23\|8@0+ * 0.5`) |
| **Range** | `140 km` (`0x8C`) | `140 km` (`14:37Z`) -> `133 km` (`15:01/15:50Z`) | `133 km` (`0x85`) | `0x5A3` `VehicleRange_km` (`31\|8@0+`) |
| **Pack Voltage** | `356.5 -> 356.4 V` | — | `355.8 -> 355.9 V` | `0x6C9` `HV_PackVoltage` (`39\|16@0+ * 0.1`) |
| **96 Cells Mean / Sum** | `3.7118 V` / `356.33 V` | — | `3.7065 V` / `355.82 V` | `0x5A1`–`0x5F7` + `0x5E0` |
| **Module Temps** | `11.5–12.5 °C` (`5x 12.5 °C`) | — | `11.5 °C` (`1x 12.5 -> 11.5 °C`) | `0x5DC`, `0x6C9` |
| **HVAC Setpoint** | `22.0 °C` (briefly `22.5 °C`) | — | `0 °C` (HVAC off/idle) | `0x5C2` bytes `0, 1, 5` (`0.5 °C/bit`) |
| **Cabin Temp** | `18.0 -> 20.0 °C` | — | `16.0 -> 28.0 °C` | `0x5C2` byte `7` (`63\|8@0+`, `0.5 °C/bit - 40`) |
| **Brake Pressure** | `25 -> 26` | — | `0` | `0x0AB` byte `3` (`31\|8@0+`) |
| **Avg Consumption** | `18.7 kWh/100km` | — | `18.8 kWh/100km` | `0x564` `TripAvgCons_Cand188` (`31\|11@0+ * 0.1`) |
| **0x66F (`B0..B1`)** | `15441 -> 15442` (HVAC ON) | — | `23369 -> 23368` (HVAC OFF) | Disproves remaining kWh; likely HV isolation resistance (kOhm) |

Also note: `0x0A8` (`STRG_A1` steering wheel angle), `0x534`, `0x020`, and `0x5FF` are active in `older.candump` (and `0x51E` multiplexes non-zero frames, `0x470` changes during HVAC/DCDC load (later identified: byte 2 producer current, byte 4 DCDC current, byte 3 still unconfirmed), and `0x667` shows active load ripple) while the vehicle is active with HVAC heating, whereas they go idle/absent in `trace_20261207_164812.asc`.

---

## 6a. Marker-Confirmed Climate / Seat Signals (`new.candump`)

The 25 markers in `new.candump` isolate each control change while the car was otherwise driving steadily.

### `0x5C2` — HVAC R3 (1 Hz)

| Marker(s) | Observed payload change | Interpretation |
| :--- | :--- | :--- |
| Temp Up / Temp Down (1–4) | bytes `0/1`: `2C 2C → 2D 2D` and back | Left/right setpoint `22.0 ↔ 22.5 °C` (`0.5 °C/bit`) |
| Fan Up / Fan Down (7–16) | byte `3` high nibble: `2 → 3 → 4 → 5` and back | `ClimBlowerPct` (`31\|4@0+`, `12.5 %/bit` = `25 → 62.5 %`) |
| HVAC Auto (17) | byte `3`: `28 → 22` | Low nibble `27\|4@0+`: `2 = Auto`, `8 = Manual` |
| Whole drive | byte `7`: `70 → 72 → … → 88` | `CabinTempCurrent = raw * 0.5 - 40` = `16 → 28 °C`; corrected to full 8-bit `63\|8@0+` (the old `62\|7` split the value at bit 7) |

### `0x611` — Heated Seat Status (1 Hz, new message)

Byte `3` contains both seat levels:

* **High nibble** (`31\|4@0+`): left seat `1 = off, 2 = low, 3 = medium, 4 = high`.
* **Low nibble** (`27\|4@0+`): right seat `2 = off, 4 = low, 6 = medium, 8 = high`.

The DBC applies `(1, -1)` and `(0.5, -1)` so both decode to `0–3`. The right-seat status updates a few seconds after the button press, so the marker windows show transitional values; the stable raw levels are still `8/6/4/2` for `3/2/1/0`.

The other bytes in `0x611` change independently (likely status/CRC/alive data) and are not decoded yet.

---

### Speed signal (`0x28A` / `0x289`)

Yes. The usable vehicle-speed signal is:

* **`0x28A` bytes 4–5**: `VehicleSpeed_Raw`, `39\|16@0+`, scale `0.01 km/h/bit`.
* **`0x289` bytes 6–7**: `VehicleSpeedA3_Raw`, `55\|16@0+`, same scaling (new mirror signal).

In `new.candump` the car is parked at the start and end, so the summary's "last value" is `0 km/h`. During the drive both vehicle-speed fields rise to a peak of **46.8 km/h at t=335.3 s**, which is consistent with a speedometer reading around **50 km/h**.

The four wheel-speed fields track the same drive but their raw values are about **1.87×** the vehicle-speed raw value. The current DBC wheel scale of `0.01` therefore shows about `87 km/h` at that moment and is marked provisional. Use `VehicleSpeed_Raw` / `VehicleSpeedA3_Raw` for actual speed until the wheel-speed scaling is confirmed.

---

### Battery power, motor torque and current

The strongest power/torque correlations in `new.candump` are:

| Signal | Behaviour | Correlation |
| :--- | :--- | :--- |
| `0x075` bytes 2–3, `EstimatedPWTWheelTorque_Raw` | Signed 12-bit torque; positive during traction, negative during regen/lift-off. Range `-1930 .. +1576` raw. | `r = 0.96` with longitudinal acceleration |
| `0x429` byte 6, `TotalDrivePowerPct` | Bidirectional power gauge centered at `100`: raw `100 = 0 %`, `200 = 100 %` (full 160 kW). Observed `25..118` = `−75..+18 %`. | `r = 0.89` with `v*a`, `r = 0.81` with acceleration |
| `0x6C9` bytes 4–5, `HV_PackVoltage` | Pack voltage sags to `348.4 V` under acceleration and rises to `360.7 V` during the strongest regen. | `r = -0.96` with `v*a` |

The extrema line up in time:

* Maximum traction gauge: `TotalDrivePowerPct = +18 %` (raw 118) at **t = 328.3 s**; maximum torque `+1576` at **t = 326.1 s**.
* Maximum regen gauge: `TotalDrivePowerPct = −75 %` (raw 25) at **t = 354.7 s**, torque `-1930` at **t = 354.9 s**, pack voltage `360.7 V` at **t = 354.8 s**.

No direct HV current frame was identified. `0x620` is a weak candidate (`r ≈ 0.75` against the power display, with an unclear offset), so it was not added.

The display is best treated as a **percentage of maximum power**, not a raw kW value: raw `100` is 0 %, raw `200` is 100 % (160 kW), and raw `0` is −100 %. In this drive it only reaches raw `118` = **+18 %**, so roughly **29 kW** of the 160 kW maximum. That is consistent with the gentle acceleration and the motor being below its peak-power speed band.

```text
P_batt ≈ TotalDrivePowerPct / 100 × 160 kW
I_batt ≈ P_batt / HV_PackVoltage
```

At +18 % this gives about 28.8 kW, or roughly 82 A at 350 V. The −75 % regen reading is a gauge request of about −120 kW, not a measured battery current; actual regen is limited by motor speed and battery acceptance.

#### Does the 82 A appear directly?

No. There is no measured battery-current signal in this capture. The closest candidate remains `0x620` bytes 2–3:

| Moment | `0x620` raw | Ariya DB 900D (`0.025 A/bit`) | `0.01 A/bit` |
| :--- | ---: | ---: | ---: |
| Rest | 48,799 | 19.9 A | 8.0 A |
| +18 % / t=328.3 s | 58,655 | 266.3 A | 106.5 A |
| +18 % / t=332.5 s | 54,303 | 157.5 A | 63.0 A |
| −75 % regen / t=354.8 s | 39,199 | −220.1 A | −88.0 A |

With the `0.01 A/bit` interpretation, **82 A falls inside the 63–106 A band** around the +18 % gauge points, but it is not an exact measured sample. `0x6C9` cannot help because its current field is zero in this Megane capture.

A `0.01 A/bit` full-scale is only about 175 A, which is enough for a **motor phase current** at 300 N·m but not for a **battery current** of roughly 450 A at 160 kW. So if `0x620` is a current, it is more likely a motor/inverter current than battery current. A full-power 70 km/h capture is needed to settle both the gauge full scale and the `0x620` scale.

At 70 km/h the motor is at about **5,228 rpm**, and 160 kW there corresponds to about **292 N·m**, almost exactly the 300 N·m rating. So a full gauge at 70 km/h fits the fixed 9.5:1 reduction and the 160 kW / 300 N·m specification. A capture of `0x429` at 70 km/h should show raw byte 6 near **200**; that would confirm the 100 % point directly.

---

### OVMS Zoe Ph2 V-CAN cross-check

The [OVMS Zoe Ph2 V-CAN decoder](https://git.0-c.de/Crash_Override/Open-Vehicle-Monitoring-System-3/src/commit/52241f8cc6da2df14ae652f1033d7502161dc6f5/vehicle/OVMS.V3/components/vehicle_renaultzoe_ph2/src/rz2_vcan.cpp) confirms several Megane layouts and explains the missing current signal.

| OVMS ID | OVMS meaning | Megane result |
| :--- | :--- | :--- |
| `0x5C2` | HVAC R3: byte 0 / 2.0 = cabin setpoint; byte 3 high nibble × 12.5 % = blower | Matches; `ClimBlowerPct` added |
| `0x43E` | HVAC A2: byte 1[7:1] × 50 W = compressor power | Matches; `HVAC_CompressorPower_W` added, observed 500–3800 W |
| `0x625` | HEVC A23: max HV charge power (`0.1 kW/bit`) and BMS operating type | Matches; added `HV_MaxChargePower_kW` and `BMS_OperatingType` |
| `0x6C9` | HEVC A22: pack voltage + HV current at start bit 53 (13 bits, 0.125 A/bit, offset −500) | Voltage matches; **bytes 6–7 are `00 00` in the Megane trace**, so current is not populated |
| `0x676` | HEVC R15: true HV battery power, `0.25 kW/bit`, offset −255 | **Absent** from the Megane bus |
| `0x47F` | METER A3: displayed vehicle speed | **Absent**; use `0x28A` |
| `0x0A4` | ATCU A5: gear/direction | **Absent** |
| `0x437` | HEVC A1: motor speed and HV battery temperature | **Absent** |

This explains why no direct battery current was found: the Zoe V-CAN source places it in `0x6C9`, but the Megane trace leaves that field at zero. The `0x429` byte 6 value is an HMI power display, not the raw HV power frame (`0x676`) used by OVMS.

OVMS reads the real values through diagnostic PIDs instead. These are useful targets for the DDT4all request explorer:

| ECU | DID | Meaning | Decoding |
| :--- | :--- | :--- | :--- |
| LBC | `0x925D` | HV battery current | `(raw * 0.03125 - 1020) * -1` A |
| LBC | `0x9005` | HV battery voltage | `raw * 0.1` V |
| INV | `0x7049` | Inverter HV current | `raw * 0.03125 - 500` A |
| INV | `0x2004` | Inverter HV voltage | `raw * 0.03125` V |

Battery power is then `voltage × current / 1000` in kW. These PIDs are not present as broadcast V-CAN frames on this Megane capture, which is why no direct current signal could be added to the DBC.

---

### Easylink CAN Waker cross-check

The [Easylink_CAN_Waker2](https://git.0-c.de/Crash_Override/Easylink_CAN_Waker2/src/branch/main) C1A profile confirmed two previously misread Megane frames:

* **`0x53B` is TIME_R1, not an uptime counter.** Waker layout: hour `7|5`, minute `15|6`, year `23|10` (+2000), second `29|6`, month `39|4`, day `47|5`. `new.candump` decodes to `19:10:22 10.12.2026`, matching the capture timestamps. The old `WakeUptimeSeconds` signal was removed.
* **`0x3C7` is IVI status** (`rxIviId`): refuse-to-sleep, display/audio availability, GPS reliability and satellite count. The new `XCB_3C7_IVI_Status` message decodes the capture as refuse-to-sleep `2`, display available `1`, audio authorize `3`, audio available `0`, GPS reliability `0`, and `17–21` satellites.

Other waker profile IDs present in the Megane trace (`0x42A`, `0x42E`, `0x434`, `0x45C`, `0x4AF`, `0x5C3`, `0x5C6`, `0x5CE`, `0x62D`, `0x632`, `0x6A7`, `0x6C8`) have vehicle-side names but no signal layouts in the waker project, so they remain unassigned. T4VS-only IDs such as `0x3B7`, `0x646`, `0x0C6`, `0x350`, and `0x550` are absent from this Megane capture.

---

### VIN anti-theft seed (`0x69F`)

The Easylink anti-theft frame contains only the **last 7 characters of the VIN**, reversed, with hex `F` appended:

```text
VIN:            XXXXXXXXXX9706848
last 7:         9706848
reversed:       8486079
append F:       8486079F
CAN 0x69F data: 84 86 07 9F
```

This is exactly the payload in `new.candump` (`0x69F#8486079F`). The image example is the same algorithm: `VRF12345678901234` → last 7 `8901234` → reversed `4321098` → `4321098F` → `43 21 09 8F`.

The frame is a 4-byte, 11-bit CAN frame on ID `0x69F`; it is not the full VIN and contains no checksum.

---

### Ariya OBD cross-check

The [open-ariya OBD reference](https://github.com/natwilson/open-ariya/blob/main/REFERENCE.md) is diagnostic rather than V-CAN, but several scales line up with our broadcast data:

| Ariya OBD value | Scale | Megane match |
| :--- | :--- | :--- |
| DA `314F` cabin PTC heater power | `x × 250 W` | Applied to `0x43E` `21\|6`: observed **250–6250 W** |
| DA `327A` A/C compressor power | `x ÷ 256 × 50 W` | Matches OVMS compressor power; **500–3800 W** |
| 744 `4008` ambient temperature | `x − 40 °C` | Matches `0x61C`; `0x2D → 5 °C` |
| 744 `444E` driver seat heater level | `level + 1` (1 off … 4 high) | Matches `0x611`: left nibble `1–4`; right nibble `2/4/6/8` = 2 × `level + 1` |
| DF `2002` motor torque | signed `x ÷ 64 N·m` | Our `0x075` torque follows acceleration (`r=0.96`), but its scale does **not** fit `/64`; it remains raw (see the 300 N·m note below) |

The Megane motor is rated **300 N·m**. The `0x075` field peaks at `+1576 / -1930` raw:

* If it is **wheel torque** (as the Easylink name `EstimatedPWTWheelTorque` suggests), `1576 N·m` at the wheel divided by the published **9.4–9.6:1** single-speed reduction is about **164–168 N·m at the motor** — about 55 % of the 300 N·m rating; regen `−1930 N·m` gives about **−201…−205 N·m**.
* If it were **motor torque**, the implied scale would be about **0.1 N·m/bit**, giving a peak of **158 N·m** — also below the rating.
* A scale of `1 N·m/bit` applied to the motor would give 1576 N·m and is impossible.

So the 300 N·m rating does not force a different peak; it confirms this was a partial-load drive. The DBC keeps the raw signal and adds `EstimatedMotorTorque_Cand` (`0.1053 N·m/bit`, i.e. wheel torque ÷ 9.5) as a directly chartable estimate.

### Gear-ratio check

Using a 2.12 m rolling circumference:

| Vehicle speed | Wheel rpm | Motor rpm at 9.4:1 | 9.5:1 | 9.6:1 |
| :--- | ---: | ---: | ---: | ---: |
| 24.5 km/h | 193 | 1,811 | 1,830 | 1,849 |
| 46.8 km/h | 368 | 3,460 | 3,497 | 3,534 |
| 50 km/h | 393 | 3,695 | 3,734 | 3,774 |
| 160 km/h | 1,258 | 11,824 | 11,950 | 12,075 |

The 9.5:1 estimate puts 160 km/h at **11,950 rpm**, essentially the published 11,925 rpm limit. At the maximum speed in this capture (46.8 km/h) the motor is only at about **3,500 rpm**, well below the **5,090 rpm** start of the peak-power band — exactly why the full 160 kW was not used.

The most interesting lead is battery current. The Ariya DB `900D` scale is:

```text
I = (raw - 48002) × 0.025 A
```

Applying it to the otherwise-unidentified `0x620` bytes 2–3 gives:

```text
at rest       raw 48799  ->  +19.9 A
max accel     raw 56543  -> +213.5 A
strong regen  raw 45087  ->  -72.9 A
```

The shape and current range are plausible, but `0x620` has only `r ≈ 0.75` against the power display and no confirmed sign/offset, so it is documented as a lead rather than added as a confirmed DBC signal.

---

### Are these markers commands or status?

On an 11-bit CAN frame the ID does not identify the source, so direction cannot be proven from the ID alone. But the timing and persistence do distinguish the two behaviours:

| ID | Behaviour at the marker | Classification |
| :--- | :--- | :--- |
| `0x611` | Seat level changes **0.4 s to several seconds after** the button marker, then stays latched until the next press. | **Status / response** |
| `0x5C2` | HVAC setpoint, blower and mode change at or just after the marker and stay latched. | **Status broadcast** (HVAC ECU) |
| `0x4B5` | Byte 0 changes **0.1–0.3 s after** `0x5C2` on fan/auto events, then persists. | Likely a follow-up state/acknowledgement, **not the initiating command** |
| `0x43E` | Compressor/PTC power follows later. | **Status** |
| `0x0A8` | Steering angle tracks the wheel continuously. | **Sensor status** |
| `0x439`, `0x631`, `0x5E4`, `0x66D`, `0x667`, `0x5B0`, `0x6C8` | Change at many unrelated moments, monotonic counters/CRC. | **Not commands** |

For the seat button specifically, **only the status is visible**: `0x611` is the feedback frame, and there is no immediate switch-command frame in this capture. The button is probably handled on a private LIN/body-CAN segment, or the request is not broadcast on the V-CAN we recorded.

Likewise, `0x5C2` is labelled as an HVAC ECU message in the DBC and its values latch as actuator state, so it is best treated as the **status/feedback** side. A real HVAC panel request would have to come from a different node/bus. To capture actual commands, the M-CAN/EXT-CAN side or the body/LIN bus would need to be recorded; a DDT4all actuator test would also show the request/response pair directly.

---

### Motor-speed search from the gear ratio

Back-calculation from vehicle speed:

```text
motor_rpm = speed_kmh × (1000 / 60) / 2.12 × 9.5
          = speed_kmh × 74.7
```

At the drive's maximum `46.6 km/h`, that predicts about **3,479 rpm**.

Scanning every 8/12/16-bit field in all 297 IDs for a linear fit against speed found one clear candidate:

| Field | Correlation | Fitted raw slope | Range |
| :--- | ---: | ---: | ---: |
| `0x472` start bit `4`, 12 bits | `r = 0.99990` | `81.6` raw/km/h | `568..3976` |

The candidate is now `MotorSpeed_Cand` in the DBC. It is not an exact 74.7-slope match:

- if the raw field is rpm, the implied reduction is roughly **10.4–10.8:1**, not 9.5:1;
- alternatively the field has a scale factor of roughly **0.9** relative to motor rpm;
- the 70 km/h full-power observation still fits: at ~5,700 rpm, 160 kW corresponds to about **268 N·m**.

The other fields in `0x472` are harmonics/subsets of the same data (slopes around `50.7`, `163.2`, etc.), not independent matches. No field in this capture produced the exact 74.7 slope.

---

### Parking brake and direction

The old `ParkingBrakeStatus : 33|2` field was wrong: it always read `1`. The actual state is in the **high nibble** of byte 4:

```text
0x451 byte 4: 9D = 1001 1101  (parked/P: bit 7 = 1)
              5D = 0101 1101  (driving: bit 7 = 0)
```

The corrected DBC signal is:

```text
ParkingBrakeStatus : 39|2@0+
  2 = parked / parking brake engaged
  1 = released while driving
```

The trace matches the drive exactly:

- start: `2` while parked
- reverse and forward: `1`
- after stopping: `2` again when P is selected

`0x47A` byte 3 also separates direction:

```text
1 = forward
4 = reverse or parked in P
```

It is added as `GearDirection_Cand`. It cannot distinguish P from R because both use `4` in this capture.

---

## 7. Next Steps to Lock Down Remaining Candidate Signals

To confirm the exact bit boundaries of the remaining unconfirmed signals (`0x5A3` / `0x564` consumption, `0x668` / `0x56A` HVAC setpoint, `0x0AB` steering angle, `0x439` odometer, gear selector, wheel-speed scaling, and charging power/current), record short targeted traces while changing one control at a time:
1. **HVAC**: setpoint, fan speed, `AUTO` and heated-seat levels are now confirmed. Remaining items: `0x668` / `0x56A` setpoint candidates, air distribution/recirculation, and byte 3 of `0x470`.
2. **Driving / Controls**: press brake, turn steering wheel left/right, cycle `P -> R -> N -> D -> B`, and accelerate gently to ~20–30 km/h. A steady 50 km/h cruise plus a full-throttle pull would calibrate `TotalDrivePowerPct` against known power and confirm the torque scaling.
3. **Charging**: plug in AC/DC charging to light up HV current, charger power, and `0x66F` / `0x6C9` / `0x429` dynamics.

---

## DDT4all marker cross-correlation (ddt.candump)

`workspace/ddt.candump` contains 116 machine-readable DDT4all markers from two ECUs over about 310 s:

- `VC1CP010_7D00_9J0_CR1_V1.0` (`0x18DADAF1 → 0x18DAF1DA`) — 113 markers, mostly charging/14 V screens.
- `RBMS_SCPU_AS00_6xx_V2.0` (`0x18DADCF1 → 0x18DAF1DC`) — 3 markers.

The strongest direct links to broadcast CAN are:

| DDT4all reading | CAN field | Evidence |
| :--- | :--- | :--- |
| `Producer current` | `0x470` byte 2 | Exactly 10/10 samples: `18,18,18,18,18,18,19,14,18,16 A` = `0x470#...12...`, `...13...`, `...0E...`, `...10...`. |
| `Low voltage power supply current supply by DCDC` | `0x470` byte 4 | `byte4 - 2` matches 9/10 samples (`18,18,...,13,30,16 A`). Byte 4 is a DCDC current/load field, not a thermal temperature. |
| `DCDC output current` | `0x470` byte 4 | About `0.05 * (byte4 - 2) A`: byte 20 → 0.90 A, 32 → 1.50 A, 18 → 0.80 A. |
| `Consolidated MainsRMSVoltage` | `0x6FE` bytes 3–4 (big endian) | `0x0680/0x0670` track `229.5 → 228 V`; fitted scale `0.1379 V/bit` across 13 active-charge samples. The same field also tracks the nearly constant available charge power, so this is marked a candidate. |

The DBC now contains:

- `0x470` `DCDC_ProducerCurrent_A` and `DCDC_OutputCurrent_Cand`.
- `0x6FE` `AC_MainsVoltage_Cand`.

Cross-checks without a direct raw match:

- DDT4all `State of charge` ≈ `58.98 %` / `User SOC` `59 %`; `0x429` `HV_SoC` reports `60 %` at the same time (0.5 %/bit, sampled at a different instant).
- DDT4all `High voltage bus Battery side` `370.4 V` is consistent with `0x6C9` pack voltage around `370.3–370.6 V`, but the diagnostic ECU reports its own measurement.
- DDT4all battery temperatures `22–24 °C` are consistent with `0x5DC`/`0x6C9` module temperatures (`23.5–25.5 °C`), again with sampling/offset differences.

Not found as direct broadcast fields:

- `ConsolidatedMainsRMSCurrent`, J1772 pilot frequency/duty/voltage, isolation impedance, and several DCDC/internal values do not map to a simple byte/word in this capture. Some are explicitly internal measurements; the VC1CP010 “send by CAN” variants are the ones that should be searched first.
- `0x43E` changes with charging current, but its DBC meaning is HVAC compressor/PTC power, so it is not used as a charge-current mapping.
- No exact match was found for the DDT4all `13.42 V` “Electrical Energy Management Battery Voltage”; `0x453` reports `12.5 V` at the same time, so this is an internal/derived measurement.

Parsing markers:

```python
import json, re
m = re.search(r"DDT4ALL_JSON (\{.*\}) \(", line)
payload = json.loads(m.group(1))
for value in payload["values"]:
    print(value["name"], value["value"], value["unit"], value["rawHex"])
```

---

## Manual marker cross-correlation (`manual_marker.candump`)

`workspace/manual_marker.candump` contains 30 manually labelled events over 614 s (1,153,294 frames, 271 IDs). The clearest new mappings are:

| Manual event | Candidate CAN field | Evidence |
| :--- | :--- | :--- |
| `Sport`, `Eco`, `Custom`, `Comfort` | `0x568` byte 0 | `0x44` during Sport, `0x21` Eco, `0x2A` Custom, `0x23` Comfort. |
| `Cruise Control On` / `Off` | `0x471` byte 3, bit 7 | `0x01 → 0xA1` at Cruise On; back to `0x01` at Off. |
| `Heated Window Back On` / `Off` | `0x317` byte 4, bit 4 | `0x00 → 0x10` when switched on, `0x10 → 0x00` when switched off. |
| `Airflow Foot` / `Front` / `Windshield` | `0x5C2` byte 2 | `0x10` = Foot, `0x20` = Front, `0x80` = Windshield. |

These are now in DBC v1.6 as `DriveMode_Cand`, `CruiseControlActive_Cand`, `HeatedRearWindow_Cand` and `AirflowMode_Cand`.

Notes from the same capture:

- `Charger on` / `Charger off` / `22kW Charging` corroborate the charging-related changes in `0x6FE`, `0x622`, `0x43E` and `0x470` already documented above.
- `Heating Off` / `car on and heating` / `AC Max` change the HVAC climate fields (`0x5C2`, `0x611`, `0x43E`) but the manual labels are not fine-grained enough to assign separate AC/heat bits from this capture alone.
- `Volume Up` / `Volume Down` did not produce a clear broadcast-CAN state change in the captured IDs; they are likely on the multimedia/steering-column side or are momentary events.
- `Brake` and `Throttle Full` markers were too short/coarse for the 10 Hz capture to isolate a new field; use the existing `0x0AB` brake-pressure and `0x075` torque candidates for those.
