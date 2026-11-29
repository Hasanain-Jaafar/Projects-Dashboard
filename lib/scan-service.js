"use strict";

// Runs the scanner in its own process, so scanning never freezes the window.

const path = require("path");
const { utilityProcess } = require("electron");

function createScanService() {
  let child = null;
  let nextId = 1;
  const pending = new Map();

  function ensure() {
    if (child) return child;
    const proc = utilityProcess.fork(
      path.join(__dirname, "..", "scan-worker.js"),
      [],
      { serviceName: "Project scanner" },
    );
    proc.on("message", ({ id, result, error }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    });
    proc.on("exit", (code) => {
      if (child !== proc) return;
      child = null;
      for (const p of pending.values())
        p.reject(new Error(`The scanner stopped unexpectedly (${code})`));
      pending.clear();
    });
    child = proc;
    return proc;
  }

  function call(method, args) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ensure().postMessage({ id, method, args });
    });
  }

  return {
    scan: (roots, opts) => call("scan", [roots, opts]),
    refresh: (request, opts) => call("refresh", [request, opts]),
    stop() {
      if (child) child.kill();
    },
  };
}

module.exports = { createScanService };
