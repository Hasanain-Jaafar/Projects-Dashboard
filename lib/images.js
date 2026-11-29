"use strict";

// Small cached copies of large project images, so cards never decode a
// multi-megabyte picture just to show a thumbnail.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { nativeImage } = require("electron");

const RESIZABLE = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
  ".avif",
  ".tiff",
]);
const SMALL_ENOUGH = 150 * 1024;
const THUMB_SIZE = 720; // longest side, sharp enough for cards and the drawer
const MAX_AGE = 60 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 4;

function createImageCache(dir) {
  const inFlight = new Map();
  const waiting = [];
  let active = 0;

  async function limited(task) {
    if (active >= CONCURRENCY) await new Promise((r) => waiting.push(r));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function generate(source, target) {
    const img = await nativeImage.createThumbnailFromPath(source, {
      width: THUMB_SIZE,
      height: THUMB_SIZE,
    });
    if (img.isEmpty()) return source;
    await fsp.mkdir(dir, { recursive: true });
    const tmp = target + ".tmp";
    await fsp.writeFile(tmp, img.toPNG());
    await fsp.rename(tmp, target);
    return target;
  }

  // The file to serve for a card or hero image. Falls back to the original.
  async function thumbnailFor(file) {
    if (!RESIZABLE.has(path.extname(file).toLowerCase())) return file;
    const st = await fsp.stat(file);
    if (st.size <= SMALL_ENOUGH) return file;

    const key = crypto
      .createHash("sha1")
      .update(`${file}|${st.mtimeMs}|${st.size}|${THUMB_SIZE}`)
      .digest("hex");
    const target = path.join(dir, key + ".png");
    try {
      await fsp.access(target);
      return target;
    } catch {}

    if (!inFlight.has(key)) {
      inFlight.set(
        key,
        limited(() => generate(file, target))
          .catch(() => file)
          .finally(() => inFlight.delete(key)),
      );
    }
    return inFlight.get(key);
  }

  async function prune() {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const st = await fsp.stat(file);
        if (Date.now() - st.mtimeMs > MAX_AGE) await fsp.rm(file);
      } catch {}
    }
  }

  return { thumbnailFor, prune };
}

module.exports = { createImageCache };
