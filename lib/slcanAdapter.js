"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { spawn, execFile } = require("child_process");
const { calculateBitTiming, dlcToLen, lenToDlc } = require("./bitTiming");

const FEEDBACK_MAP = {
  "1": "InvalidCommand",
  "2": "InvalidParameter",
  "3": "AdapterMustBeOpen",
  "4": "AdapterMustBeClosed",
  "5": "ErrorFromHAL",
  "6": "UnsupportedFeature",
  "7": "TxBufferFull",
  "8": "BusIsOff",
  "9": "NoTxInSilentMode",
  ":": "BaudrateNotSet",
  ";": "OptBytesProgrFailed",
  "<": "ResetRequired",
  "=": "ParamOutOfRange",
};

function scanSerialPorts() {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const ps = [
        "$ErrorActionPreference='SilentlyContinue'",
        "$pnp = Get-CimInstance Win32_SerialPort | Select-Object DeviceID, Name, Description",
        "$names = [System.IO.Ports.SerialPort]::GetPortNames()",
        "$out = @()",
        "foreach ($n in $names) {",
        "  $m = $pnp | Where-Object { $_.DeviceID -eq $n } | Select-Object -First 1",
        "  $out += [PSCustomObject]@{ path=$n; label=if($m){$m.Name}else{$n}; detail=if($m){$m.Description}else{'Serial Port'} }",
        "}",
        "$out | ConvertTo-Json -Compress",
      ].join("; ");
      execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 5000 }, (err, stdout) => {
        if (err || !stdout.trim()) return resolve([]);
        try {
          const parsed = JSON.parse(stdout.trim());
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          resolve(arr.map((x) => ({ id: x.path, path: x.path, label: x.label || x.path, detail: x.detail || "" })));
        } catch {
          resolve([]);
        }
      });
      return;
    }

    // Linux / macOS
    const ports = [];
    try {
      const devs = fs.readdirSync("/dev");
      for (const d of devs) {
        if (/^(ttyACM|ttyUSB|cu\.usbmodem|cu\.usbserial)/.test(d)) {
          ports.push({
            id: `/dev/${d}`,
            path: `/dev/${d}`,
            label: `/dev/${d}`,
            detail: "USB Serial / CDC-ACM",
          });
        }
      }
      // Enrich with /dev/serial/by-id if present
      const byIdDir = "/dev/serial/by-id";
      if (fs.existsSync(byIdDir)) {
        for (const link of fs.readdirSync(byIdDir)) {
          const full = path.join(byIdDir, link);
          try {
            const target = path.resolve(byIdDir, fs.readlinkSync(full));
            const match = ports.find((p) => p.path === target);
            if (match) match.detail = link;
          } catch {}
        }
      }
    } catch {}
    ports.sort((a, b) => a.path.localeCompare(b.path));
    resolve(ports);
  });
}

function windowsSerialError(portPath, stderrText, exitCode) {
  const clean = String(stderrText || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\r/g, "")
    .trim();
  const lines = clean.split("\n").map((line) => line.trim()).filter(Boolean);
  const detail = lines.slice(-4).join(" ");
  const denied = /UnauthorizedAccess|Access\s+(to\s+the\s+port\s+)?.*denied|verweigert|Berechtigung|Zugriff/i.test(clean);
  const suffix = detail ? ` Details: ${detail}` : "";
  const err = new Error(
    denied
      ? `Access to ${portPath} was denied ("keine Berechtigung"). Another program is probably using this COM port. Close other CAN/serial tools and any previous XCB CAN Studio window, click "Release COM Port", then retry.${suffix}`
      : `Cannot open ${portPath} (Windows COM bridge exited with code ${exitCode}).${suffix}`
  );
  err.code = denied ? "SLCAN_PORT_ACCESS_DENIED" : "SLCAN_PORT_OPEN_FAILED";
  return err;
}

function posixSerialError(portPath, detail, code = "") {
  const text = String(detail || "");
  const denied =
    code === "EACCES" ||
    /permission denied|EACCES|Keine Berechtigung|Zugriff verweigert|not permitted/i.test(text);
  const busy = code === "EBUSY" || /device or resource busy|EBUSY|resource busy/i.test(text);
  let message;
  if (denied) {
    message =
      `Permission denied opening ${portPath}. On Linux, add your user to the serial group: ` +
      `sudo usermod -aG dialout $USER (or "uucp" on Arch), then log out and back in. ` +
      `You can also check "ls -l ${portPath}" and stop ModemManager if it is holding the port.` +
      (text ? ` Details: ${text}` : "");
  } else if (busy) {
    message =
      `Cannot open ${portPath}: the device is busy. ModemManager or another serial/CAN program is using it. ` +
      `Stop ModemManager ("sudo systemctl stop ModemManager") or close the other program, then retry.` +
      (text ? ` Details: ${text}` : "");
  } else {
    message = `Cannot open ${portPath}: ${text || "unknown serial error"}`;
  }
  const err = new Error(message);
  err.code = denied ? "SLCAN_PORT_ACCESS_DENIED" : busy ? "SLCAN_PORT_BUSY" : "SLCAN_PORT_OPEN_FAILED";
  return err;
}

function releaseStaleWindowsSerialBridges() {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      return resolve({ released: 0, unsupported: true });
    }
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$p = Get-CimInstance Win32_Process -Filter \"Name = 'powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*SerialBridge*' }",
      "if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; ($p | Measure-Object).Count } else { 0 }",
    ].join("; ");
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim()));
      resolve({ released: Number(String(stdout).trim()) || 0, unsupported: false });
    });
  });
}

class SlcanAdapter extends EventEmitter {
  constructor() {
    super();
    this.transport = "slcan";
    this.portPath = "";
    this.connected = false;
    this.streaming = false;
    this.fd = null;
    this.readStream = null;
    this.winProc = null;
    this.rxBuffer = "";
    this.pendingWaiters = [];
    this.startTimeMs = Date.now();
    this.info = null;
    this.busStatus = {
      state: "Stopped",
      busLoadPct: 0,
      rxErr: 0,
      txErr: 0,
      lastError: "",
    };
  }

  async connect(portPath) {
    await this.disconnect();
    this.portPath = portPath;
    this.rxBuffer = "";
    this.startTimeMs = Date.now();
    try {
      if (process.platform === "win32") {
        await this._openWindowsSerial(portPath);
      } else {
        await this._openPosixSerial(portPath);
      }

      this.connected = true;

      // Reset any prior session cleanly ('C' never sends a response per Elmue manual)
      await this._writeRaw("C\r");
      await delay(40);
      // Enable Feedback mode ('MF') so commands return '#\r' or '#<err>\r'
      await this.sendCommand("MF", true);

      // Query Elmue Version & Capabilities ('V')
      const verLine = await this.sendCommand("V", false, "+");
      const info = parseVersionResponse(verLine);

      // Query BOOT0 status ('*Boot0:?')
      try {
        const bootResp = await this.sendCommand("*Boot0:?", false, "+");
        info.boot0Enabled = bootResp.trim() === "+1";
      } catch {
        info.boot0Enabled = null;
      }

      info.transport = "Elmue SLCAN (Serial CDC)";
      info.port = portPath;
      info.supportsFd = Boolean(info.limits?.data?.brp_max > 0);
      this.info = info;
      return info;
    } catch (err) {
      // Never leave a COM port (or PowerShell bridge) open after a failed connect.
      try {
        await this.disconnect();
      } catch {}
      throw err;
    }
  }

  async _openPosixSerial(portPath) {
    await new Promise((resolve, reject) => {
      const sttyFlag = process.platform === "darwin" ? "-f" : "-F";
      execFile(
        "stty",
        [sttyFlag, portPath, "115200", "raw", "-echo", "-echoe", "-echok", "-onlcr", "cs8", "-cstopb", "-parenb"],
        (err, _stdout, stderr) => {
          if (err) {
            return reject(posixSerialError(portPath, stderr || err.message, err.code));
          }
          resolve();
        }
      );
    });

    try {
      this.fd = fs.openSync(portPath, fs.constants.O_RDWR | fs.constants.O_NOCTTY);
    } catch (err) {
      throw posixSerialError(portPath, err.message, err.code);
    }
    this.readStream = fs.createReadStream(null, { fd: this.fd, autoClose: false, highWaterMark: 4096 });
    this.readStream.on("data", (chunk) => this._onChunk(chunk.toString("latin1")));
    this.readStream.on("error", (err) => {
      this.emit("log", { level: "error", message: `Serial read error: ${err.message}` });
    });
  }

  async _openWindowsSerial(portPath) {
    const safePort = portPath.replace(/"/g, "");
    // Inline C# bridge: stdin receives Base64-encoded SLCAN commands, stdout
    // carries serial bytes, and a background thread writes to the COM port.
    const csBridge = `
$code = @"
using System;
using System.IO.Ports;
using System.Text;
using System.Threading;
public class SerialBridge {
  public static void Run(string port) {
    var sp = new SerialPort(port, 115200, Parity.None, 8, StopBits.One);
    sp.DtrEnable = true;
    sp.RtsEnable = true;
    sp.ReadTimeout = 50;
    sp.Open();
    Console.WriteLine("__READY__");
    Console.Out.Flush();
    var running = true;
    var t = new Thread(() => {
      try {
        string line;
        while (running && (line = Console.ReadLine()) != null) {
          var bytes = Convert.FromBase64String(line);
          sp.Write(bytes, 0, bytes.Length);
        }
      } catch {}
      running = false;
    });
    t.IsBackground = true;
    t.Start();
    var buf = new byte[4096];
    while (running && sp.IsOpen) {
      try {
        int n = sp.Read(buf, 0, buf.Length);
        if (n > 0) {
          Console.Write(Encoding.GetEncoding("ISO-8859-1").GetString(buf, 0, n));
          Console.Out.Flush();
        }
      } catch (TimeoutException) {
      } catch { break; }
    }
    try { sp.Close(); } catch {}
  }
}
"@
Add-Type -TypeDefinition $code
[SerialBridge]::Run("${safePort}")
`;

    this.winProc = spawn("powershell.exe", ["-NoProfile", "-Command", csBridge], { stdio: ["pipe", "pipe", "pipe"] });
    this._closingBridge = false;

    await new Promise((resolve, reject) => {
      let settled = false;
      let stderrText = "";
      const timer = setTimeout(() => {
        fail(Object.assign(new Error(
          `Timed out opening ${portPath}. The COM port may be in use by another program or a stale PowerShell bridge. Click "Release COM Port" and retry.`
        ), { code: "SLCAN_PORT_TIMEOUT" }));
      }, 6000);

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._closingBridge = true;
        try {
          this.winProc?.kill();
        } catch {}
        this.winProc = null;
        reject(err);
      };

      const onData = (chunk) => {
        const s = chunk.toString("latin1");
        if (!s.includes("__READY__")) return;
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.winProc.stdout.off("data", onData);
        const rest = s.split("__READY__")[1]?.replace(/^\r?\n/, "") || "";
        if (rest) this._onChunk(rest);
        this.winProc.stdout.on("data", (c) => this._onChunk(c.toString("latin1")));
        resolve();
      };

      this.winProc.stdout.on("data", onData);
      this.winProc.stderr.on("data", (d) => {
        const text = d.toString("latin1");
        stderrText += text;
        const line = text.trim();
        if (line) this.emit("log", { level: "warn", message: line });
      });
      this.winProc.once("error", (err) => {
        fail(Object.assign(new Error(`Cannot start the Windows COM bridge: ${err.message}`), { code: "SLCAN_BRIDGE_FAILED" }));
      });
      this.winProc.once("exit", (code) => {
        if (settled) {
          if (!this._closingBridge) {
            this.connected = false;
            this.streaming = false;
            this.emit("log", { level: "error", message: `Windows COM bridge exited (${code}); the adapter is disconnected.` });
          }
          return;
        }
        fail(windowsSerialError(portPath, stderrText, code));
      });
    });
  }

  async _writeRaw(str) {
    if (!this.connected && this.fd === null && !this.winProc) return;
    if (process.platform === "win32" && this.winProc?.stdin.writable) {
      const b64 = Buffer.from(str, "latin1").toString("base64");
      this.winProc.stdin.write(b64 + "\n");
      return;
    }
    if (this.fd !== null) {
      const buf = Buffer.from(str, "latin1");
      fs.writeSync(this.fd, buf);
    }
  }

  async sendCommand(cmd, expectFeedback = true, expectPrefix = null, timeoutMs = 1200) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWaiters = this.pendingWaiters.filter((w) => w !== waiter);
        reject(new Error(`Timeout waiting for response to "${cmd}"`));
      }, timeoutMs);

      const waiter = {
        cmd,
        expectFeedback,
        expectPrefix,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.pendingWaiters.push(waiter);
      this._writeRaw(`${cmd}\r`).catch((err) => {
        clearTimeout(timer);
        this.pendingWaiters = this.pendingWaiters.filter((w) => w !== waiter);
        reject(err);
      });
    });
  }

  async configureAndStart(cfg) {
    if (!this.connected || !this.info) throw new Error("SLCAN adapter is not connected");
    // Ensure closed before setting bitrates
    await this._writeRaw("C\r");
    await delay(40);
    await this.sendCommand("MF", true);

    const fclkHz = (this.info.clockMhz || 160) * 1_000_000;
    const nomTiming = calculateBitTiming(
      fclkHz,
      Number(cfg.nominalBitrate) || 500000,
      Number(cfg.nominalSamplePct) || 75,
      this.info.limits?.nominal
    );
    if (!nomTiming) throw new Error(`Cannot compute nominal timing for ${cfg.nominalBitrate} bps @ ${this.info.clockMhz} MHz`);

    try {
      await this.sendCommand(`s${nomTiming.brp},${nomTiming.seg1},${nomTiming.seg2},${nomTiming.sjw}`, true);
    } catch (err) {
      throw new Error(
        `${err.message}. Nominal timing BRP=${nomTiming.brp}, Seg1=${nomTiming.seg1}, Seg2=${nomTiming.seg2}, SJW=${nomTiming.sjw} ` +
          `for ${cfg.nominalBitrate || 500000} bps at ${this.info.clockMhz} MHz was rejected by the adapter. ` +
          `Check the nominal bitrate/sample point or select a supported bitrate.`
      );
    }

    this.enableFd = Boolean(cfg.enableFd);
    let dataTiming = null;
    if (cfg.enableFd) {
      if (!this.info.supportsFd) throw new Error("Connected adapter does not support CAN-FD");
      dataTiming = calculateBitTiming(
        fclkHz,
        Number(cfg.dataBitrate) || 2000000,
        Number(cfg.dataSamplePct) || 75,
        this.info.limits?.data
      );
      if (!dataTiming) throw new Error(`Cannot compute CAN-FD data timing for ${cfg.dataBitrate} bps @ ${this.info.clockMhz} MHz`);
      try {
        await this.sendCommand(`y${dataTiming.brp},${dataTiming.seg1},${dataTiming.seg2},${dataTiming.sjw}`, true);
      } catch (err) {
        throw new Error(
          `${err.message}. CAN-FD data timing BRP=${dataTiming.brp}, Seg1=${dataTiming.seg1}, Seg2=${dataTiming.seg2}, SJW=${dataTiming.sjw} ` +
            `for ${cfg.dataBitrate || 2000000} bps was rejected. If this vehicle uses a Classic CAN bus, disable "Enable CAN-FD (64B)" and try again.`
        );
      }
    }

    // Configure optional adapter flags one at a time. Older firmware versions
    // reject the combined "MFEDSAB" command with #2 InvalidParameter even
    // though they support individual flags (and feedback is already enabled).
    const optionalCommand = async (cmd, label) => {
      try {
        await this.sendCommand(cmd, true);
        return true;
      } catch (err) {
        this.emit("log", {
          level: "warn",
          message: `Adapter rejected ${label} (${cmd}): ${err.message}. Continuing without it.`,
        });
        return false;
      }
    };

    await optionalCommand("ME", "CAN error reports");
    await optionalCommand("MS", "ESI reports");
    await optionalCommand("MD", "debug reports");
    await optionalCommand(cfg.autoRetransmit !== false ? "MA" : "Ma", "auto-retransmit");
    await optionalCommand(cfg.autoRecover !== false ? "MB" : "Mb", "Bus-Off auto-recovery");

    if (typeof cfg.termination === "boolean") {
      try {
        await this.sendCommand(cfg.termination ? "MR" : "Mr", true);
      } catch (err) {
        this.emit("log", { level: "warn", message: `Termination toggle unsupported: ${err.message}` });
      }
    }

    const busloadSec = Math.max(0, Math.min(25, Math.round((Number(cfg.busloadIntervalMs) || 1000) / 100)));
    await this.sendCommand(`L${busloadSec}`, true);

    const openCmd =
      cfg.mode === "silent"
        ? "OS"
        : cfg.mode === "internal_loopback"
        ? "OI"
        : cfg.mode === "external_loopback"
        ? "OE"
        : "ON";
    await this.sendCommand(openCmd, true);

    this.startTimeMs = Date.now();
    this.streaming = true;
    this.busStatus.state = "Active";
    this.emit("status", this.busStatus);
    return { nominalTiming: nomTiming, dataTiming };
  }

  async stop() {
    if (!this.connected) return;
    await this._writeRaw("C\r");
    this.streaming = false;
    this.busStatus.state = "Stopped";
    this.busStatus.busLoadPct = 0;
    this.emit("status", this.busStatus);
  }

  async identify(blink) {
    if (!this.connected) return;
    await this.sendCommand(blink ? "MI" : "Mi", true);
  }

  async setTermination(enable) {
    if (!this.connected) return;
    await this.sendCommand(enable ? "MR" : "Mr", true);
  }

  async sendFrame(pkt) {
    if (!this.connected || !this.streaming) throw new Error("Adapter must be open and streaming");
    const data = Buffer.from(pkt.dataHex || "", "hex");
    const ext = Boolean(pkt.ext);
    const idHex = ext
      ? (pkt.canId & 0x1fffffff).toString(16).toUpperCase().padStart(8, "0")
      : (pkt.canId & 0x7ff).toString(16).toUpperCase().padStart(3, "0");

    let cmdChar = ext ? "T" : "t";
    if (pkt.rtr && !pkt.fdf) cmdChar = ext ? "R" : "r";
    else if (pkt.fdf) {
      if (pkt.brs) cmdChar = ext ? "B" : "b";
      else cmdChar = ext ? "D" : "d";
    }

    const dlc = pkt.rtr ? Math.min(8, pkt.dlc ?? data.length) : lenToDlc(data.length);
    const dlcHex = dlc.toString(16).toUpperCase();
    const paddedLen = pkt.rtr ? 0 : dlcToLen(dlc);
    const padded = Buffer.alloc(paddedLen, 0);
    data.copy(padded, 0, 0, Math.min(data.length, paddedLen));
    const payloadHex = pkt.rtr ? "" : padded.toString("hex").toUpperCase();

    await this.sendCommand(`${cmdChar}${idHex}${dlcHex}${payloadHex}`, true);
  }

  async disconnect() {
    this.streaming = false;
    if (this.connected) {
      try {
        await this._writeRaw("C\r");
      } catch {}
    }
    this.connected = false;
    for (const w of this.pendingWaiters) w.reject(new Error("Disconnected"));
    this.pendingWaiters = [];

    if (this.readStream) {
      try {
        this.readStream.destroy();
      } catch {}
      this.readStream = null;
    }
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {}
      this.fd = null;
    }
    if (this.winProc) {
      this._closingBridge = true;
      try {
        this.winProc.kill();
      } catch {}
      this.winProc = null;
    }
  }

  _onChunk(str) {
    this.rxBuffer += str;
    let idx;
    while ((idx = this.rxBuffer.search(/[\r\n\x07]/)) !== -1) {
      const sep = this.rxBuffer[idx];
      const line = this.rxBuffer.slice(0, idx);
      this.rxBuffer = this.rxBuffer.slice(idx + 1);
      if (sep === "\x07") {
        this._handleLine("\x07");
      } else if (line.length > 0) {
        this._handleLine(line);
      }
    }
  }

  _handleLine(line) {
    // 1. Command feedback or string responses for pending waiters
    if (line.startsWith("#") || line === "\x07") {
      const w = this.pendingWaiters.find((x) => x.expectFeedback);
      if (w) {
        this.pendingWaiters = this.pendingWaiters.filter((x) => x !== w);
        if (line === "#") w.resolve("#");
        else if (line === "\x07") w.reject(new Error(`Command "${w.cmd}" failed: legacy SLCAN error (<BEL>)`));
        else {
          const code = line[1];
          w.reject(new Error(`Command "${w.cmd}" failed: firmware feedback #${code}: ${FEEDBACK_MAP[code] || "UnknownError"}`));
        }
        return;
      }
    }

    if (line.startsWith("+")) {
      const w = this.pendingWaiters.find((x) => x.expectPrefix === "+");
      if (w) {
        this.pendingWaiters = this.pendingWaiters.filter((x) => x !== w);
        w.resolve(line);
        return;
      }
    }

    // 2. Async status / debug / busload / errors
    if (line.startsWith(">")) {
      this.emit("log", { level: "debug", message: line.slice(1) });
      return;
    }
    if (line.startsWith("L")) {
      const pct = Number(line.slice(1));
      if (Number.isFinite(pct)) {
        this.busStatus.busLoadPct = pct;
        this.emit("status", this.busStatus);
      }
      return;
    }
    if (line.startsWith("E") && line.length >= 9) {
      const b0 = parseInt(line.slice(1, 3), 16);
      const appFlags = parseInt(line.slice(3, 5), 16);
      const txErr = parseInt(line.slice(5, 7), 16);
      const rxErr = parseInt(line.slice(7, 9), 16);
      const busStateBits = b0 & 0x30;
      this.busStatus.state =
        busStateBits === 0x30
          ? "BusOff"
          : busStateBits === 0x20
          ? "ErrorPassive"
          : busStateBits === 0x10
          ? "ErrorWarning"
          : "Active";
      this.busStatus.rxErr = rxErr;
      this.busStatus.txErr = txErr;
      this.busStatus.lastError = `bus=0x${b0.toString(16)} app=0x${appFlags.toString(16)}`;
      this.emit("status", this.busStatus);
      return;
    }

    // 3. CAN / CAN-FD Frame
    const frame = parseSlcanFrame(line, (Date.now() - this.startTimeMs) / 1000);
    if (frame) {
      this.emit("frame", frame);
    }
  }
}

function parseSlcanFrame(line, tRel) {
  const ch = line[0];
  if (!"tTrRdDbB".includes(ch)) return null;

  const ext = ch === ch.toUpperCase();
  const rtr = ch === "r" || ch === "R";
  const fdf = "dDbB".includes(ch);
  const brs = ch === "b" || ch === "B";
  const idLen = ext ? 8 : 3;
  if (line.length < 1 + idLen + 1) return null;

  const canId = parseInt(line.slice(1, 1 + idLen), 16);
  const dlc = parseInt(line[1 + idLen], 16);
  if (!Number.isFinite(canId) || !Number.isFinite(dlc)) return null;

  let body = line.slice(1 + idLen + 1);
  let esi = false;
  if (fdf && body.endsWith("S")) {
    esi = true;
    body = body.slice(0, -1);
  }

  const byteLen = dlcToLen(dlc);
  const expectedHexLen = rtr ? 0 : byteLen * 2;
  const dataHex = rtr ? "" : body.slice(0, expectedHexLen).toUpperCase();

  return {
    t: tRel,
    epochSec: Date.now() / 1000,
    canId,
    ext,
    rtr,
    fdf,
    brs,
    esi,
    dlc,
    len: byteLen,
    dataHex,
  };
}

function parseVersionResponse(line) {
  // "+Board: Multiboard\tMCU: STM32G431\tDevID: 1128\tFirmware: 251218\tSlcan: 106\tClock: 160\tChannels: 1\tQuartz: Yes\tLimits: 512,256,128,128,32,32,16,16\tHAL: 1.2.4\tSerial: 1234"
  const kv = {};
  const parts = line.replace(/^\+/, "").split("\t");
  for (const p of parts) {
    const idx = p.indexOf(":");
    if (idx > 0) kv[p.slice(0, idx).trim()] = p.slice(idx + 1).trim();
  }

  const limNums = (kv.Limits || "").split(",").map(Number);
  const fwNum = Number(kv.Firmware);
  const fwHex = Number.isFinite(fwNum) ? fwNum.toString(16).padStart(6, "0") : kv.Firmware || "";
  const fwFormatted =
    fwHex.length === 6 ? `20${fwHex.slice(0, 2)}-${fwHex.slice(2, 4)}-${fwHex.slice(4, 6)}` : kv.Firmware || "Unknown";

  return {
    firmwareType: "CANable 2.5 ElmüSoft",
    board: kv.Board || "Unknown",
    mcu: kv.MCU || "Unknown",
    devId: kv.DevID ? `0x${Number(kv.DevID).toString(16).toUpperCase()}` : "",
    firmwareVersion: fwFormatted,
    slcanVersion: kv.Slcan || "",
    clockMhz: Number(kv.Clock) || 160,
    channels: Number(kv.Channels) || 1,
    quartz: kv.Quartz === "Yes",
    halVersion: kv.HAL || "",
    serial: kv.Serial || "",
    supportsFd: Boolean((limNums[4] || 0) > 0),
    limits: {
      nominal: {
        brp_min: 1,
        brp_max: limNums[0] || 512,
        seg1_min: 1,
        seg1_max: limNums[1] || 256,
        seg2_min: 1,
        seg2_max: limNums[2] || 128,
        sjw_max: limNums[3] || 128,
      },
      data: {
        brp_min: 1,
        brp_max: limNums[4] || 0,
        seg1_min: 1,
        seg1_max: limNums[5] || 0,
        seg2_min: 1,
        seg2_max: limNums[6] || 0,
        sjw_max: limNums[7] || 0,
      },
    },
  };
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = {
  SlcanAdapter,
  scanSerialPorts,
  releaseStaleWindowsSerialBridges,
  parseSlcanFrame,
  parseVersionResponse,
};
