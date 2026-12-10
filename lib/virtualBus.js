"use strict";

const { EventEmitter } = require("events");

/**
 * Tiny in-process CAN bus used by the Virtual adapter.
 *
 * Host -> nodes: every frame transmitted by the application is published to
 * the virtual ECU nodes.  Node -> host: responses are emitted as normal
 * adapter "frame" events so the existing OBD/ISO-TP stack and live views see
 * them exactly like frames from real hardware.
 */
class VirtualBus {
  constructor(onHostFrame = null) {
    this.onHostFrame = onHostFrame;
    this.nodes = new Set();
  }

  addNode(node) {
    this.nodes.add(node);
  }

  removeNode(node) {
    this.nodes.delete(node);
  }

  publishFromHost(frame) {
    for (const node of this.nodes) {
      try {
        node.receive(frame);
      } catch {
        // A misbehaving virtual ECU must not break the bus.
      }
    }
  }

  publishFromNode(frame) {
    if (!this.onHostFrame) return;
    try {
      this.onHostFrame(frame);
    } catch {}
  }

  clear() {
    this.nodes.clear();
  }
}

/**
 * Adapter-shaped object handed to a virtual ECU's IsoTpTransport.
 * `sendFrame` publishes the ECU's response on the host bus, while
 * `receive` is called by VirtualBus for frames transmitted by the host.
 */
class VirtualNodeAdapter extends EventEmitter {
  constructor(bus, name = "virtual-ecu") {
    super();
    this.bus = bus;
    this.name = name;
    this.transport = "virtual-node";
    this.connected = true;
    this.streaming = true;
    this.enableFd = true;
    if (bus) bus.addNode(this);
  }

  receive(frame) {
    this.emit("frame", frame);
  }

  async sendFrame(frame) {
    if (!this.bus) return;
    this.bus.publishFromNode({ ...frame, virtualEcu: this.name });
  }

  destroy() {
    if (this.bus) this.bus.removeNode(this);
    this.removeAllListeners();
  }
}

module.exports = { VirtualBus, VirtualNodeAdapter };
