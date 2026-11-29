"use strict";

// Path checks and the folder operations that must never destroy existing data.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

// Windows paths are case-insensitive.
const normalize = (p) => path.resolve(p).toLowerCase();

// True when `target` is `base` itself or something inside it.
function isInside(base, target) {
  const rel = path.relative(normalize(base), normalize(target));
  if (rel === "") return true;
  return !(
    rel === ".." ||
    rel.startsWith(".." + path.sep) ||
    path.isAbsolute(rel)
  );
}

function isInsideAny(bases, target) {
  if (typeof target !== "string" || !target) return false;
  return (bases || []).some((b) => b && isInside(b, target));
}

async function exists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

const taken = (dest) =>
  new Error(`"${path.basename(dest)}" already exists in the destination`);

// Rename without ever replacing something that is already there.
async function renameNoClobber(from, to) {
  // A change of letter case only is the same item on Windows.
  if (normalize(from) !== normalize(to) && (await exists(to))) throw taken(to);
  await fsp.rename(from, to);
}

// Move a folder, including to another drive. An existing destination is never
// merged into or overwritten, and the source is only removed after a complete
// copy is in place.
async function moveNoClobber(from, to, { rename = fsp.rename } = {}) {
  if (isInside(from, to))
    throw new Error("A folder cannot be moved into itself");
  if (await exists(to)) throw taken(to);
  try {
    await rename(from, to);
    return;
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
  }

  // Copy into a new staging folder first, so a failed copy can be removed
  // without touching anything that was already on the destination drive.
  const staging = await fsp.mkdtemp(
    path.join(path.dirname(to), ".moving-"),
  );
  try {
    const copy = path.join(staging, path.basename(to));
    await fsp.cp(from, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    if (await exists(to)) throw taken(to);
    await fsp.rename(copy, to);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }

  try {
    await fsp.rm(from, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    throw new Error(
      `Copied to "${to}", but the original could not be fully removed (${err.message})`,
    );
  }
}

module.exports = { isInside, isInsideAny, renameNoClobber, moveNoClobber };
