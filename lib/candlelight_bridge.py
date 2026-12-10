#!/usr/bin/env python3
"""
Cross-platform (Windows WinUSB + Linux libusb-1.0) NDJSON bridge
for Elmue CANable 2.5 Candlelight firmware.
"""

import json
import os
import sys
import threading
import time

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
ELMUE_DIR = os.path.join(HERE, "elmue_py")
sys.path.insert(0, ELMUE_DIR)

from Candlelight import Candlelight, kCanPacket, eErrorLevel  # noqa: E402
from Candlelight_def import eDeviceFlags, eMessageType, ePinStatus  # noqa: E402
from Utils import Utils  # noqa: E402

if sys.platform == "win32":
    from OsLibrary_Windows import OsLibrary  # noqa: E402
else:
    from OsLibrary_Linux import OsLibrary  # noqa: E402


def len_to_dlc(length: int) -> int:
    if length <= 8:
        return max(0, length)
    if length <= 12:
        return 9
    if length <= 16:
        return 10
    if length <= 20:
        return 11
    if length <= 24:
        return 12
    if length <= 32:
        return 13
    if length <= 48:
        return 14
    return 15


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def enumerate_devices() -> list:
    os_lib = OsLibrary()
    devs = os_lib.EnumDevices(True)
    out = []
    for idx, d in enumerate(devs):
        out.append({
            "index": idx,
            "id": f"candle:{idx}:{d.ms_SerialNo}:{d.ms32_Interface}",
            "path": d.ms_DevicePath,
            "label": f"{d.ms_Product or 'Candlelight'} (CH{d.GetCanChannel()})",
            "detail": f"SN:{d.ms_SerialNo or 'N/A'} | {d.ms_Interface} | {d.ms_DevicePath}",
            "channel": d.GetCanChannel(),
            "serial": d.ms_SerialNo,
        })
    return out


def extract_info(candle: Candlelight) -> dict:
    info = candle.mk_Info
    cap = info.mk_Capability
    cap_fd = info.mk_CapabilityFD
    dv = info.mk_DeviceVersion
    bi = info.mk_BoardInfo

    def fmt_bcd(v: int) -> str:
        s = f"{v:06x}"
        return f"20{s[:2]}-{s[2:4]}-{s[4:6]}" if len(s) == 6 else Utils.FormatBcdVersion(v)

    boot0_enabled = None
    try:
        boot0_enabled = candle.IsBootPinEnabled()
    except Exception:
        pass

    return {
        "transport": "Elmue Candlelight (USB)",
        "firmwareType": "CANable 2.5 ElmüSoft" if info.mb_IsElmueSoft else "Legacy Candlelight",
        "board": bi.BoardName.decode("ascii", errors="replace").strip("\x00"),
        "mcu": bi.McuName.decode("ascii", errors="replace").strip("\x00"),
        "devId": f"0x{bi.McuDeviceID:X}",
        "firmwareVersion": fmt_bcd(dv.sw_version_bcd),
        "hwVersion": Utils.FormatBcdVersion(dv.hw_version_bcd),
        "halVersion": f"{dv.hal_ver_high}.{dv.hal_ver_mid}.{dv.hal_ver_low}",
        "clockMhz": cap.fclk_can // 1_000_000,
        "channels": dv.icount + 1,
        "channelIndex": info.mu8_Channel + 1,
        "quartz": bool(bi.BoardFlags & 0x01),
        "usbHighSpeed": bool(bi.BoardFlags & 0x02),
        "serial": info.ms_Serial,
        "product": info.ms_Product,
        "vendor": info.ms_Vendor,
        "boot0Enabled": boot0_enabled,
        "supportsFd": info.mb_SupportsFD,
        "supportsTermination": bool(cap.feature & eDeviceFlags.GS_DevFlagTermination),
        "limits": {
            "nominal": {
                "brp_min": cap_fd.time_nom.brp_min if info.mb_SupportsFD else cap.time.brp_min,
                "brp_max": cap_fd.time_nom.brp_max if info.mb_SupportsFD else cap.time.brp_max,
                "seg1_min": cap_fd.time_nom.seg1_min if info.mb_SupportsFD else cap.time.seg1_min,
                "seg1_max": cap_fd.time_nom.seg1_max if info.mb_SupportsFD else cap.time.seg1_max,
                "seg2_min": cap_fd.time_nom.seg2_min if info.mb_SupportsFD else cap.time.seg2_min,
                "seg2_max": cap_fd.time_nom.seg2_max if info.mb_SupportsFD else cap.time.seg2_max,
                "sjw_max": cap_fd.time_nom.sjw_max if info.mb_SupportsFD else cap.time.sjw_max,
            },
            "data": {
                "brp_min": cap_fd.time_data.brp_min if info.mb_SupportsFD else 0,
                "brp_max": cap_fd.time_data.brp_max if info.mb_SupportsFD else 0,
                "seg1_min": cap_fd.time_data.seg1_min if info.mb_SupportsFD else 0,
                "seg1_max": cap_fd.time_data.seg1_max if info.mb_SupportsFD else 0,
                "seg2_min": cap_fd.time_data.seg2_min if info.mb_SupportsFD else 0,
                "seg2_max": cap_fd.time_data.seg2_max if info.mb_SupportsFD else 0,
                "sjw_max": cap_fd.time_data.sjw_max if info.mb_SupportsFD else 0,
            },
        },
    }


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "--scan":
        try:
            emit({"ok": True, "devices": enumerate_devices()})
            return 0
        except Exception as ex:
            emit({"ok": False, "error": str(ex), "devices": []})
            return 0

    candle = Candlelight()
    rx_running = False
    rx_thread = None
    start_time = time.time()
    lock = threading.Lock()

    def rx_loop() -> None:
        nonlocal rx_running
        while rx_running:
            try:
                recv = candle.ReceiveData(80)
                if recv is None:
                    continue
                if recv.me_MesgType == eMessageType.RxFrame:
                    pkt = candle.RxFrameToCanPacket(recv)
                    now = time.time()
                    emit({
                        "type": "frame",
                        "t": round(now - start_time, 6),
                        "epochSec": now,
                        "canId": int(pkt.mu32_ID),
                        "ext": bool(pkt.mb_29bit),
                        "rtr": bool(pkt.mb_RTR),
                        "fdf": bool(pkt.mb_FDF),
                        "brs": bool(pkt.mb_BRS),
                        "esi": bool(pkt.mb_ESI),
                        "dlc": len_to_dlc(len(pkt.mu8_Data)) if not pkt.mb_RTR else (pkt.mu8_Data[0] if pkt.mu8_Data else 0),
                        "len": len(pkt.mu8_Data),
                        "dataHex": bytes(pkt.mu8_Data).hex().upper(),
                    })
                elif recv.me_MesgType == eMessageType.Busload and recv.mk_Busload is not None:
                    emit({"type": "status", "busLoadPct": int(recv.mk_Busload.bus_load)})
                elif recv.me_MesgType == eMessageType.Error:
                    msg, bus_state, lvl = candle.FormatCanErrors(recv)
                    state_names = {0: "Active", 0x10: "ErrorWarning", 0x20: "ErrorPassive", 0x30: "BusOff"}
                    emit({
                        "type": "status",
                        "state": state_names.get(int(bus_state), "Active"),
                        "lastError": msg,
                        "rxErr": int(recv.mk_Error.err_data[7]) if recv.mk_Error else 0,
                        "txErr": int(recv.mk_Error.err_data[6]) if recv.mk_Error else 0,
                    })
                elif recv.me_MesgType == eMessageType.String:
                    emit({"type": "log", "level": "debug", "message": candle.ConvertStringFrame(recv)})
            except Exception as ex:
                emit({"type": "log", "level": "error", "message": f"Candlelight RX error: {ex}"})
                rx_running = False
                break

    emit({"type": "ready"})

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        cmd = json.loads(raw)
        cid = cmd.get("reqId")
        op = cmd.get("op")
        try:
            if op == "connect":
                idx = int(cmd.get("index", 0))
                devs = candle.mi_OsLibrary.EnumDevices(True)
                if idx < 0 or idx >= len(devs):
                    raise RuntimeError(f"Candlelight device index {idx} not found")
                candle.Open(devs[idx])
                candle.EnableTxEcho(False)
                emit({"type": "reply", "reqId": cid, "ok": True, "info": extract_info(candle)})

            elif op == "configure_start":
                if rx_running:
                    rx_running = False
                    if rx_thread:
                        rx_thread.join(timeout=1.0)
                    candle.Reset()

                nom = cmd["nominal"]
                candle.SetBitrate(False, int(nom["brp"]), int(nom["seg1"]), int(nom["seg2"]))
                if cmd.get("enableFd") and cmd.get("data"):
                    dat = cmd["data"]
                    candle.SetBitrate(True, int(dat["brp"]), int(dat["seg1"]), int(dat["seg2"]))

                interval = max(0, min(255, round(int(cmd.get("busloadIntervalMs", 1000)) / 100)))
                candle.EnableBusLoadReport(interval)

                flags = eDeviceFlags.GS_DevFlagNone
                mode = cmd.get("mode", "normal")
                if mode == "silent":
                    flags |= eDeviceFlags.GS_DevFlagListenOnly
                elif mode == "internal_loopback":
                    flags |= eDeviceFlags.GS_DevFlagLoopback | eDeviceFlags.GS_DevFlagListenOnly
                elif mode == "external_loopback":
                    flags |= eDeviceFlags.GS_DevFlagLoopback

                if cmd.get("autoRetransmit") is False:
                    flags |= eDeviceFlags.GS_DevFlagOneShot
                if cmd.get("autoRecover") is False:
                    flags |= eDeviceFlags.MKB_DevFlagManualRecover

                start_time = time.time()
                candle.Start(flags)
                rx_running = True
                rx_thread = threading.Thread(target=rx_loop, daemon=True)
                rx_thread.start()
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "stop":
                rx_running = False
                if rx_thread:
                    rx_thread.join(timeout=1.0)
                    rx_thread = None
                candle.Reset()
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "send":
                with lock:
                    pkt = kCanPacket()
                    pkt.mu32_ID = int(cmd["canId"])
                    pkt.mb_29bit = bool(cmd.get("ext", False))
                    pkt.mb_RTR = bool(cmd.get("rtr", False))
                    pkt.mb_FDF = bool(cmd.get("fdf", False))
                    pkt.mb_BRS = bool(cmd.get("brs", False))
                    pkt.mu8_Data = bytearray.fromhex(cmd.get("dataHex", ""))
                    candle.SendPacket(pkt)
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "identify":
                candle.Identify(bool(cmd.get("blink", True)))
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "recover":
                candle.RecoverBusOff()
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "disconnect":
                rx_running = False
                if rx_thread:
                    rx_thread.join(timeout=1.0)
                    rx_thread = None
                candle.Close()
                emit({"type": "reply", "reqId": cid, "ok": True})

            elif op == "quit":
                rx_running = False
                candle.Close()
                break

            else:
                emit({"type": "reply", "reqId": cid, "ok": False, "error": f"Unknown op {op}"})

        except Exception as ex:
            emit({"type": "reply", "reqId": cid, "ok": False, "error": str(ex)})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
