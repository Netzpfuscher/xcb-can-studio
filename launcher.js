#!/usr/bin/env node
"use strict";

/**
 * Portable launcher used by the Windows release.
 * Starts the HTTP server on the first free port and opens the default browser.
 */

const { spawn } = require("child_process");
const { createServer } = require("./server");

const BASE_PORT = Number(process.env.PORT || 3456);
const MAX_TRIES = 20;
let attempt = 0;

function openBrowser(url) {
  if (process.env.XCB_NO_BROWSER === "1") return;
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn(process.env.ComSpec || "cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], { detached: true, stdio: "ignore" });
    } else {
      child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    }
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is printed below if the browser cannot be opened automatically.
  }
}

function listen(port) {
  const server = createServer();
  server.once("error", (err) => {
    if (err && err.code === "EADDRINUSE" && attempt < MAX_TRIES) {
      attempt++;
      console.warn(`Port ${port} is busy, trying ${port + 1}...`);
      setTimeout(() => listen(port + 1), 50);
      return;
    }
    console.error(`Cannot start XCB CAN Studio: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${port}`;
    console.log("");
    console.log("  XCB CAN Studio is running");
    console.log(`  ${url}`);
    console.log("  Close this window to stop the server.");
    console.log("");
    openBrowser(url);
  });
}

listen(BASE_PORT);
