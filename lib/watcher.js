"use strict";

// Watches the project folders and reports WHICH paths changed, so only the
// affected projects have to be scanned again.

const fs = require("fs");
const path = require("path");

const IGNORE_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  ".svelte-kit",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "env",
  "vendor",
  ".idea",
  ".vscode",
  "bin",
  "obj",
]);

// Beyond this many distinct paths a full rescan is cheaper than tracking them.
const MAX_PENDING = 500;

// The few files inside .git that change on commit, checkout, stage or push.
// The scanner runs Git with --no-optional-locks, so it never writes them itself.
const GIT_STATE = /(^|[\\/])\.git[\\/](HEAD|index|packed-refs|refs[\\/].+)$/i;

function isIgnoredRel(rel) {
  let text = String(rel);
  const git = GIT_STATE.exec(text);
  // Judge a Git state file by the folders above .git only.
  if (git && !text.endsWith(".lock")) text = text.slice(0, git.index);
  return text
    .split(/[\\/]/)
    .some((seg) => IGNORE_SEGMENTS.has(seg.toLowerCase()));
}

// Debounces changes with a maximum wait, and holds them while `canFlush()`
// is false (window hidden or minimised). Call `resume()` when it is true again.
function createChangeBatcher({
  onFlush,
  canFlush = () => true,
  quietMs = 1200,
  maxWaitMs = 8000,
}) {
  const changes = new Map(); // path -> event type
  let full = false;
  let firstAt = 0;
  let timer = null;
  let held = false;

  const hasPending = () => full || changes.size > 0;

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!hasPending()) return;
    if (!canFlush()) {
      held = true;
      return;
    }
    const payload = {
      full,
      changes: full
        ? []
        : [...changes].map(([p, type]) => ({ path: p, type })),
    };
    changes.clear();
    full = false;
    held = false;
    firstAt = 0;
    onFlush(payload);
  }

  function schedule() {
    if (held) return;
    const now = Date.now();
    if (!firstAt) firstAt = now;
    clearTimeout(timer);
    // Constant writes must not postpone the refresh forever.
    const wait = Math.max(0, Math.min(quietMs, firstAt + maxWaitMs - now));
    timer = setTimeout(flush, wait);
  }

  return {
    add(changedPath, type) {
      if (!full) {
        // "rename" (something appeared or vanished) outranks "change".
        if (changes.get(changedPath) !== "rename")
          changes.set(changedPath, type);
        if (changes.size > MAX_PENDING) {
          full = true;
          changes.clear();
        }
      }
      schedule();
    },
    addFull() {
      full = true;
      changes.clear();
      schedule();
    },
    resume() {
      if (held) {
        held = false;
        flush();
      }
    },
    cancel() {
      clearTimeout(timer);
      timer = null;
      changes.clear();
      full = false;
      held = false;
      firstAt = 0;
    },
  };
}

function createProjectWatcher(batcher) {
  let watchers = [];

  function close() {
    for (const w of watchers) {
      try {
        w.close();
      } catch {}
    }
    watchers = [];
  }

  function stop() {
    close();
    batcher.cancel();
  }

  // A watch on a folder is not told when that folder itself is moved, renamed
  // or deleted, so also watch (not recursively) the folder that holds it.
  function watchParents(roots) {
    const parents = new Map(); // parent folder -> Map(lower-case name -> root)
    for (const root of roots) {
      const parent = path.dirname(root);
      if (parent === root) continue; // a drive root
      if (!parents.has(parent)) parents.set(parent, new Map());
      parents.get(parent).set(path.basename(root).toLowerCase(), root);
    }
    for (const [parent, names] of parents) {
      try {
        const w = fs.watch(parent, (event, filename) => {
          if (event !== "rename" || !filename) return;
          const root = names.get(String(filename).toLowerCase());
          if (root) batcher.add(root, "rename");
        });
        w.on("error", () => {});
        watchers.push(w);
      } catch {
        /* the parent is missing or cannot be watched */
      }
    }
  }

  // Replacing the watched folders keeps changes that are still waiting.
  function start(roots) {
    close();
    watchParents(roots || []);
    for (const root of roots || []) {
      try {
        const w = fs.watch(root, { recursive: true }, (event, filename) => {
          if (!filename) return batcher.addFull(); // Windows lost track
          if (isIgnoredRel(filename)) return;
          batcher.add(path.join(root, String(filename)), event);
        });
        w.on("error", () => batcher.addFull());
        watchers.push(w);
      } catch {
        /* folder is missing or on a drive that cannot be watched */
      }
    }
  }

  return { start, stop };
}

module.exports = { createChangeBatcher, createProjectWatcher, isIgnoredRel };
