XCB CAN Studio — Portable Windows Release
=========================================

This package runs on Windows 10/11 x64 without installing Node.js, npm, or a
Python runtime. The bundled node.exe is the official Node.js v24.22.1 runtime.

Quick start
-----------
1. Extract the whole ZIP to a writable folder, for example:
      C:\Tools\XCB-CAN-Studio
   Do not run it from inside the ZIP viewer.
2. Double-click:
      Start XCB CAN Studio.bat
3. Your default browser opens:
      http://127.0.0.1:3456
   If it does not open, copy the URL printed in the console window.
4. Use the Adapter Setup & Live tab to connect an adapter, or choose the
   Virtual CANable simulator for testing.
5. Close the console window to stop the server.

What is included
----------------
  app\server.js, app\lib\, app\public\   XCB CAN Studio application
  app\ecu_def\ecu.zip                     DDT4all ECU database (required)
  app\launcher.js                         starts the server and browser
  workspace\                              recordings, logs, DBC files
  node.exe                                bundled Node.js runtime
  node-LICENSE.txt                        Node.js license
  README-Windows.txt                      this file

Supported adapters
------------------
Virtual CANable 2.5 simulator
  Fully self-contained. Includes six DDT4all-aware virtual ECUs
  (BCM, ESC/ABS, BMS, front camera, audio amplifier, HVAC) plus a standard
  OBD-II ECM. Use this to try the software without hardware.

SLCAN / Elmue CANable 2.5 over USB serial (COM port)
  Fully self-contained. Windows' built-in PowerShell/.NET SerialPort bridge is
  used, so no npm or Python package is needed. Install the normal USB serial
  driver for your adapter if Windows does not create a COM port automatically.

Candlelight / WinUSB
  The optional Candlelight bridge is written in Python and needs Python 3 with
  pyusb and libusb. Those are not bundled in this dependency-free release.
  Use SLCAN or the Virtual adapter if Python is not installed.

DDT4all diagnostics
-------------------
Open Tools -> DDT4all Diagnostics. The included app\ecu_def\ecu.zip provides the
car/ECU database. Select a car and ECU, scan for ECUs, open a layout, and start
the diagnostic session. The Virtual adapter's emulated ECUs are marked
"Virtual" in scan results. Use "Show non-matching ECUs" to see every DDT4all
version stored at the same address.

Data and privacy
----------------
The server listens only on 127.0.0.1 (this PC). It does not open a public port.
Recorded logs and saved DBC files are written to the workspace folder next to
this file. ecu.zip is read in place and is not extracted.

Troubleshooting
---------------
- Port already in use: the launcher automatically tries the next free port and
  opens the correct URL. If an old XCB CAN Studio console is open, close it.
- Browser does not open: use the http://127.0.0.1:... URL printed in the
  console.
- Antivirus / SmartScreen warning: node.exe is the official Node.js v24.22.1
  binary. Its license is included. If Windows marks the ZIP as blocked,
  right-click the ZIP -> Properties -> Unblock before extracting (or do the
  same on node.exe after extracting). You can verify the binary against
  nodejs.org.
- COM port not found: check Windows Device Manager, install the adapter's USB
  serial driver, then click "Scan Adapters" in Adapter Setup & Live.
- "Access denied" / "keine Berechtigung" when connecting a COM port:
  another program is holding the port, or a previous XCB CAN Studio attempt
  left its PowerShell serial bridge running. Close other CAN/serial programs,
  disconnect any old adapter, click "Release COM Port" in Adapter Setup & Live,
  unplug/replug the adapter, then connect again. Closing and reopening this app
  also releases its own bridges.
- To stop the app: close the console window running the server.

Version
-------
XCB CAN Studio 1.0.0
Node.js 24.22.1 (Windows x64)
