"use strict";

// Starting editors and terminals on Windows. Nothing here blocks the main process.

const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const env = (name) => process.env[name] || "";

// Join onto an environment folder, or skip the candidate if it is not set.
const under = (name, ...parts) =>
  env(name) ? path.join(env(name), ...parts) : null;

function candidates() {
  return [
    {
      id: "zed",
      name: "Zed",
      command: "zed",
      exe: "zed.exe",
      paths: [
        under("LOCALAPPDATA", "Programs", "Zed", "Zed.exe"),
        under("LOCALAPPDATA", "Zed", "zed.exe"),
        under("ProgramFiles", "Zed", "Zed.exe"),
      ],
    },
    {
      id: "code",
      name: "VS Code",
      command: "code",
      exe: "Code.exe",
      paths: [
        under("LOCALAPPDATA", "Programs", "Microsoft VS Code", "Code.exe"),
        under("ProgramFiles", "Microsoft VS Code", "Code.exe"),
        under("ProgramFiles(x86)", "Microsoft VS Code", "Code.exe"),
      ],
    },
    {
      id: "cursor",
      name: "Cursor",
      command: "cursor",
      exe: "Cursor.exe",
      paths: [
        under("LOCALAPPDATA", "Programs", "cursor", "Cursor.exe"),
        under("ProgramFiles", "cursor", "Cursor.exe"),
      ],
    },
  ];
}

// All PATH matches for a command name.
function where(command) {
  return new Promise((resolve) => {
    execFile(
      "where.exe",
      [command],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve([]);
        resolve(
          String(stdout)
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        );
      },
    );
  });
}

// `where` often lists a shell script first (`bin\code`), which Windows cannot
// start. Prefer a real .exe, including the one that sits above a .cmd launcher.
function pickExecutable(matches, exeName, exists = fs.existsSync) {
  const exe = matches.find((m) => /\.exe$/i.test(m));
  if (exe) return exe;
  const script = matches.find((m) => /\.(cmd|bat)$/i.test(m));
  if (!script) return null;
  if (exeName) {
    let dir = path.dirname(script);
    for (let up = 0; up < 5; up++) {
      const found = path.join(dir, exeName);
      if (exists(found)) return found;
      dir = path.dirname(dir);
    }
  }
  return script;
}

async function findEditor(ed) {
  const known = ed.paths.find((p) => p && fs.existsSync(p));
  const command = known || pickExecutable(await where(ed.command), ed.exe);
  return command ? { id: ed.id, name: ed.name, command } : null;
}

let detection = null;

// Cached. `fresh` forces another look (for example after installing an editor).
function detectEditors({ fresh = false } = {}) {
  if (fresh || !detection) {
    detection = Promise.all(candidates().map(findEditor)).then((list) =>
      list.filter(Boolean),
    );
  }
  return detection;
}

// Resolves once the process has started, or reports why it could not.
function start(file, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { stdio: "ignore", ...options });
    } catch (err) {
      resolve({ ok: false, error: err.message, code: err.code });
      return;
    }
    child.once("error", (err) =>
      resolve({ ok: false, error: err.message, code: err.code }),
    );
    child.once("spawn", () => {
      child.unref();
      resolve({ ok: true, child });
    });
  });
}

// .cmd / .bat files only run through cmd.exe.
async function startScript(script, dir) {
  // cmd.exe expands %NAME% even inside quotes, so refuse rather than guess.
  if (script.includes("%") || dir.includes("%"))
    return { ok: false, error: "Paths containing % need an .exe editor command" };
  const r = await start(
    "cmd.exe",
    ["/d", "/s", "/c", `""${script}" "${dir}""`],
    { windowsVerbatimArguments: true, windowsHide: true },
  );
  if (!r.ok) return r;
  // A launcher script that fails does so quickly, with a non-zero exit code.
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: true }), 4000);
    r.child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(
        code
          ? { ok: false, error: `The editor command failed (exit code ${code})` }
          : { ok: true },
      );
    });
  });
}

// The command for a custom entry, or null if no such program exists.
async function resolveCustom(entry) {
  if (/[\\/]/.test(entry)) return fs.existsSync(entry) ? entry : null;
  return pickExecutable(await where(entry), null);
}

async function chosenEditor(editorId) {
  let editors = await detectEditors();
  if (!editors.length || !editors.every((e) => fs.existsSync(e.command)))
    editors = await detectEditors({ fresh: true });
  return editors.find((e) => e.id === editorId) || editors[0] || null;
}

async function launchEditor(command, dir) {
  if (/\.(cmd|bat)$/i.test(command)) return startScript(command, dir);

  const r = await start(command, [dir], { detached: true, windowsHide: true });
  return r.ok
    ? { ok: true }
    : { ok: false, error: `Could not start the editor: ${r.error}` };
}

async function openInEditor(dir, editorId, customCommand) {
  const entry = String(customCommand || "")
    .trim()
    .replace(/^"(.*)"$/, "$1");

  if (entry) {
    const command = await resolveCustom(entry);
    if (command) return launchEditor(command, dir);
  }

  const editor = await chosenEditor(editorId);
  const missing = `Custom editor command "${entry}" was not found`;
  if (!editor)
    return { ok: false, error: entry ? missing : "No editor found" };

  const result = await launchEditor(editor.command, dir);
  if (entry && result.ok) {
    result.warning = `Opened in ${editor.name}. To stop this message, clear "${entry}" in Settings → Editor: no program has that name.`;
  }
  return result;
}

async function openTerminal(dir) {
  // Windows Terminal treats ";" as a command separator, so escape it.
  const wt = await start("wt.exe", ["-d", dir.replace(/;/g, "\\;")], {
    detached: true,
  });
  if (wt.ok) return { ok: true };
  // Plain Command Prompt. The folder is passed as the working directory, so it
  // never becomes part of a command line.
  const cmd = await start("cmd.exe", ["/d", "/c", "start", "cmd.exe"], {
    cwd: dir,
    windowsHide: true,
  });
  return cmd.ok ? { ok: true } : { ok: false, error: cmd.error };
}

module.exports = { detectEditors, openInEditor, openTerminal, pickExecutable };
