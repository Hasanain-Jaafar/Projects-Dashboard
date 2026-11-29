"use strict";

// Entry point of the scanner utility process.

const scanner = require("./scanner");

const METHODS = { scan: scanner.scan, refresh: scanner.refresh };

process.parentPort.on("message", async ({ data }) => {
  const { id, method, args } = data;
  try {
    const result = await METHODS[method](...args);
    process.parentPort.postMessage({ id, result });
  } catch (err) {
    process.parentPort.postMessage({ id, error: String(err.message || err) });
  }
});
