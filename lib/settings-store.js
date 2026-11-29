"use strict";

// The single owner of settings.json. Everything else sends small patches here,
// so two writers can never overwrite each other's changes.
//
// Safety rules:
//  - writes go to a temporary file that is then renamed over the real one;
//  - the previous good file is kept as settings.json.bak;
//  - a damaged file is set aside (never overwritten) and the backup is used;
//  - if the file exists but cannot be read at all, saving is refused.

const fs = require("fs");
const path = require("path");

const DEFAULTS = Object.freeze({
  roots: [],
  sort: "name",
  view: "grid",
  closeToTray: true,
  gitEnabled: true,
  captureScreenshots: true,
});

const isPlainObject = (v) =>
  !!v && typeof v === "object" && !Array.isArray(v);

const isStringArray = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const oneOf = (...allowed) => (v) => allowed.includes(v);
const isString = (v) => typeof v === "string";
const isBool = (v) => typeof v === "boolean";
const isStringOrNull = (v) => v === null || typeof v === "string";

// Known keys and the shape each must have. Unknown keys are preserved on disk
// (they may come from a newer version) but cannot be set through a patch.
const SCHEMA = {
  roots: isStringArray,
  sort: isString,
  view: oneOf("grid", "list"),
  ratings: isPlainObject,
  liveUrls: isPlainObject,
  favorites: isPlainObject,
  tags: isPlainObject,
  notes: isPlainObject,
  descriptions: isPlainObject,
  names: isPlainObject,
  statuses: isPlainObject,
  theme: oneOf("system", "light", "dark"),
  accent: isString,
  editor: isStringOrNull,
  editorCommand: isString,
  closeToTray: isBool,
  gitEnabled: isBool,
  captureScreenshots: isBool,
  density: oneOf("comfortable", "compact"),
  lastDialogDir: isString,
};

// Keep only known keys with a valid value.
function sanitize(data) {
  const out = {};
  if (!isPlainObject(data)) return out;
  for (const [key, valid] of Object.entries(SCHEMA)) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    if (!valid(data[key])) continue;
    // Each tag list must be a list of strings, or the UI cannot render it.
    if (key === "tags" && !Object.values(data[key]).every(isStringArray))
      continue;
    out[key] = data[key];
  }
  return out;
}

// -> { state: "ok", data } | { state: "missing" } | { state: "corrupt" }
//    | { state: "unreadable", error }
function readFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { state: "missing" };
    return { state: "unreadable", error: err };
  }
  try {
    const data = JSON.parse(raw.replace(/^﻿/, ""));
    return isPlainObject(data) ? { state: "ok", data } : { state: "corrupt" };
  } catch {
    return { state: "corrupt" };
  }
}

// Windows can briefly lock a file (antivirus, indexer), so retry the rename.
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const transient = ["EPERM", "EACCES", "EBUSY"].includes(err.code);
      if (!transient || attempt >= 5) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flush: true });
    renameWithRetry(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function createSettingsStore(file) {
  const backup = file + ".bak";
  let cache = null;
  let blocked = null; // reason saving is refused
  let warning = null; // something the user should be told about

  function setAside() {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = file.replace(/\.json$/i, "") + `.damaged-${stamp}.json`;
    try {
      renameWithRetry(file, dest);
      return dest;
    } catch (err) {
      blocked = `The damaged settings file could not be set aside (${err.message})`;
      return null;
    }
  }

  function load() {
    const main = readFile(file);
    if (main.state === "ok") return main.data;

    if (main.state === "unreadable") {
      blocked = `The settings file could not be read (${main.error.message})`;
      warning = blocked + ". Changes will not be saved.";
      return {};
    }

    const saved = main.state === "corrupt" ? setAside() : null;
    const bak = readFile(backup);
    if (bak.state === "ok") {
      warning = "The settings file was damaged or missing. Restored the backup.";
      return bak.data;
    }
    if (main.state === "corrupt") {
      warning = blocked
        ? blocked + ". Changes will not be saved."
        : `The settings file was damaged and no backup was usable. A copy was kept at ${saved}.`;
    }
    return {};
  }

  function current() {
    if (!cache) {
      const data = load();
      // Drop values with the wrong shape so they cannot break the UI.
      const clean = sanitize(data);
      const extra = {};
      for (const key of Object.keys(data))
        if (!(key in SCHEMA)) extra[key] = data[key];
      cache = Object.assign({}, DEFAULTS, extra, clean);
    }
    return cache;
  }

  function write(next) {
    if (blocked) return { ok: false, error: blocked };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Only a file that still parses may replace the backup.
      if (readFile(file).state === "ok") fs.copyFileSync(file, backup);
      writeAtomic(file, JSON.stringify(next, null, 2));
      cache = next;
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  return {
    get: () => structuredClone(current()),
    update(patch) {
      return write(Object.assign({}, current(), sanitize(patch)));
    },
    takeWarning() {
      current();
      const w = warning;
      warning = null;
      return w;
    },
  };
}

module.exports = { createSettingsStore, sanitize, writeAtomic, DEFAULTS };
