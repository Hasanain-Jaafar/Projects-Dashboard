"use strict";

const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  protocol,
  net,
  session,
  shell,
  clipboard,
  Tray,
  Menu,
  nativeTheme,
  globalShortcut,
} = require("electron");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const { pathToFileURL, fileURLToPath } = require("url");

const { createSettingsStore, sanitize, writeAtomic } = require("./lib/settings-store");
const {
  isInside,
  isInsideAny,
  renameNoClobber,
  moveNoClobber,
} = require("./lib/fs-ops");
const { createChangeBatcher, createProjectWatcher } = require("./lib/watcher");
const { detectEditors, openInEditor, openTerminal } = require("./lib/launch");
const { createScanService } = require("./lib/scan-service");
const { createImageCache } = require("./lib/images");
const { thumbPathFor, captureSite } = require("./capture");

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".tiff": "image/tiff",
};

const APP_PAGE = path.join(__dirname, "renderer", "index.html");
const APP_ICON = path.join(__dirname, "assets", "icon.ico");
const SCREENSHOT_TTL = 7 * 24 * 60 * 60 * 1000;

// The ID Windows uses to group taskbar buttons and pick their icon. The
// installed app must match build.appId (the installer's shortcuts use it).
// Development runs get their own, so they are not mistaken for Electron.
const APP_ID = app.isPackaged
  ? "com.projectsdashboard.app"
  : "com.projectsdashboard.app.dev";
app.setAppUserModelId(APP_ID);

// No default menu: the window is frameless and never shows one.
Menu.setApplicationMenu(null);

// Custom scheme so the renderer can show local project images.
protocol.registerSchemesAsPrivileged([
  { scheme: "local", privileges: { standard: true, secure: true } },
]);

// Packaged builds get their own user-data folder. This keeps an installed app
// from inheriting settings written by a development run (same machine), and
// guarantees a fresh install on any machine starts empty.
if (app.isPackaged) {
  app.setPath(
    "userData",
    path.join(app.getPath("appData"), "Projects Dashboard"),
  );
}

// Only one copy may run, so two copies never write the same settings.
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) app.quit();
else
  app.on("second-instance", () => {
    if (app.isReady()) showWindow();
  });

let mainWindow = null;
let tray = null;
let isQuitting = false;
let store = null;
let imageCache = null;
const scanService = createScanService();

const screenshotDir = () => path.join(app.getPath("userData"), "thumbnails");

// ---------- Which paths the window may act on ----------
// Folders the user picked in a dialog or dropped on the window this session.
const approvedDirs = new Set();

function allowedBases() {
  return [...store.get().roots, ...approvedDirs];
}

function assertAllowed(p) {
  if (!isInsideAny(allowedBases(), p))
    throw new Error("That path is outside your project folders");
  return p;
}

// After a rename or move, an added folder lives at a new path.
function approveRelocated(from, to) {
  for (const root of store.get().roots) {
    if (isInside(from, root))
      approvedDirs.add(path.join(to, path.relative(from, root)));
  }
}

async function assertAllowedDir(p) {
  assertAllowed(p);
  if (!(await fsp.stat(p)).isDirectory()) throw new Error("Not a folder");
  return p;
}

// ---------- IPC (only accepted from the app's own page) ----------
function isAppUrl(url) {
  try {
    return (
      fileURLToPath(url.split(/[?#]/)[0]).toLowerCase() ===
      APP_PAGE.toLowerCase()
    );
  } catch {
    return false;
  }
}

function isTrustedSender(event) {
  return !!(
    mainWindow &&
    event.sender === mainWindow.webContents &&
    event.senderFrame &&
    isAppUrl(event.senderFrame.url)
  );
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted sender");
    return fn(...args);
  });
}

function listen(channel, fn) {
  ipcMain.on(channel, (event) => {
    if (isTrustedSender(event)) fn();
  });
}

// Turn thrown errors into { ok: false, error } results.
async function attempt(fn) {
  try {
    return Object.assign({ ok: true }, await fn());
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Build a safe child path, rejecting traversal / invalid Windows filename chars.
function safeJoin(base, name) {
  if (typeof name !== "string") throw new Error("Name is required");
  const clean = name.trim();
  if (!clean) throw new Error("Name is required");
  if (/[\\/]/.test(clean)) throw new Error("Name cannot contain slashes");
  if (clean === "." || clean === "..") throw new Error("Invalid name");
  if (/[<>:"|?*\u0000-\u001f]/.test(clean))
    throw new Error("Name contains invalid characters");
  return path.join(base, clean);
}

// ---------- File dialogs ----------
// Electron no longer lets Windows remember the last folder, so we do.
function lastDialogDir() {
  const dir = store.get().lastDialogDir;
  return dir && fs.existsSync(dir) ? dir : app.getPath("documents");
}

const rememberDialogDir = (dir) => store.update({ lastDialogDir: dir });

// ---------- Git remote ----------
function normalizeRemote(url) {
  if (!url) return null;
  const u = String(url).trim();
  const scp = u.match(/^git@([^:]+):(.+)$/i);
  if (scp) return "https://" + scp[1] + "/" + scp[2].replace(/\.git$/i, "");
  const ssh = u.match(/^ssh:\/\/git@([^/]+)\/(.+)$/i);
  if (ssh) return "https://" + ssh[1] + "/" + ssh[2].replace(/\.git$/i, "");
  if (/^https?:\/\//i.test(u)) return u.replace(/\.git$/i, "");
  return null;
}

// ---------- Auto-update (electron-updater over GitHub releases) ----------
function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send(channel, payload);
}

let updater = null;

// Loaded on first use, so it adds nothing to startup time.
function getUpdater() {
  if (updater) return updater;
  const { autoUpdater } = require("electron-updater");
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  const status = (payload) => sendToRenderer("update:status", payload);
  autoUpdater.on("checking-for-update", () => status({ state: "checking" }));
  autoUpdater.on("update-available", (info) =>
    status({ state: "available", version: info && info.version }),
  );
  autoUpdater.on("update-not-available", () => status({ state: "none" }));
  autoUpdater.on("download-progress", (p) =>
    status({
      state: "downloading",
      percent: Math.round((p && p.percent) || 0),
    }),
  );
  autoUpdater.on("update-downloaded", (info) =>
    status({ state: "ready", version: info && info.version }),
  );
  autoUpdater.on("error", (err) =>
    status({ state: "error", message: String((err && err.message) || err) }),
  );
  updater = autoUpdater;
  return updater;
}

function initUpdater() {
  if (!app.isPackaged) return; // updates only apply to installed builds
  const check = () =>
    getUpdater()
      .checkForUpdates()
      .catch(() => {});
  // Check shortly after launch so the window exists to receive the result,
  // then re-check periodically so a new release is noticed without a restart.
  setTimeout(check, 3000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

// ---------- Tray + window ----------
function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  try {
    tray = new Tray(APP_ICON); // Windows picks the right size from the .ico
    tray.setToolTip("Projects");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Show Projects  (Ctrl+Shift+D)", click: showWindow },
        { label: "Hide", click: () => mainWindow && mainWindow.hide() },
        { type: "separator" },
        {
          label: "Quit",
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on("click", showWindow);
  } catch {
    /* tray not available */
  }
}

function registerShortcuts() {
  try {
    globalShortcut.register("Control+Shift+D", () => {
      if (mainWindow && mainWindow.isVisible() && mainWindow.isFocused())
        mainWindow.hide();
      else showWindow();
    });
  } catch {
    /* ignore */
  }
}

// ---------- Auto-detect projects (file watching) ----------
const changeBatcher = createChangeBatcher({
  canFlush: () =>
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized(),
  onFlush: (payload) => sendToRenderer("projects:changed", payload),
});
const projectWatcher = createProjectWatcher(changeBatcher);

// Save a patch, and watch the new folders if they changed.
function updateSettings(patch) {
  const before = JSON.stringify(store.get().roots);
  const result = store.update(patch);
  const roots = store.get().roots;
  if (result.ok && JSON.stringify(roots) !== before) projectWatcher.start(roots);
  return result;
}

// ---------- IPC ----------
function registerSettingsIpc() {
  handle("settings:get", () => store.get());
  handle("settings:warning", () => store.takeWarning());

  handle("settings:update", (patch) => {
    if (patch && Array.isArray(patch.roots)) {
      // The page may keep or remove folders, but can only add ones the user
      // picked in a dialog or dropped on the window.
      const known = new Set(
        [...store.get().roots, ...approvedDirs].map((r) => r.toLowerCase()),
      );
      if (!patch.roots.every((r) => known.has(String(r).toLowerCase())))
        return { ok: false, error: "That folder was not chosen by you" };
    }
    return updateSettings(patch);
  });

  handle("settings:export", () =>
    attempt(async () => {
      const r = await dialog.showSaveDialog(mainWindow, {
        title: "Export configuration",
        defaultPath: path.join(
          lastDialogDir(),
          "projects-dashboard-config.json",
        ),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      writeAtomic(r.filePath, JSON.stringify(store.get(), null, 2));
      rememberDialogDir(path.dirname(r.filePath));
      return { path: r.filePath };
    }),
  );

  handle("settings:import", () =>
    attempt(async () => {
      const r = await dialog.showOpenDialog(mainWindow, {
        title: "Import configuration",
        defaultPath: lastDialogDir(),
        properties: ["openFile"],
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (r.canceled || !r.filePaths.length)
        return { ok: false, canceled: true };
      const raw = await fsp.readFile(r.filePaths[0], "utf8");
      const data = sanitize(JSON.parse(raw.replace(/^﻿/, "")));
      if (!Object.keys(data).length)
        return { ok: false, error: "Not a configuration file" };

      // An editor command is a program that will be run, so ask first.
      if (
        data.editorCommand &&
        data.editorCommand !== store.get().editorCommand
      ) {
        const answer = await dialog.showMessageBox(mainWindow, {
          type: "warning",
          message: "Use the imported editor command?",
          detail: `This configuration runs the following program when you open a project:\n\n${data.editorCommand}`,
          buttons: ["Don't use it", "Use it"],
          defaultId: 0,
          cancelId: 0,
        });
        if (answer.response !== 1) delete data.editorCommand;
      }

      const saved = updateSettings(data);
      if (!saved.ok) return saved;
      rememberDialogDir(path.dirname(r.filePaths[0]));
      return {};
    }),
  );
}

function registerProjectIpc() {
  handle("folder:choose", async (multi) => {
    const properties = ["openDirectory"];
    if (multi !== false) properties.push("multiSelections");
    const r = await dialog.showOpenDialog(mainWindow, {
      title: multi === false ? "Choose a folder" : "Choose project folders",
      buttonLabel: "Add",
      defaultPath: lastDialogDir(),
      properties,
    });
    if (r.canceled || !r.filePaths.length) return [];
    for (const dir of r.filePaths) approvedDirs.add(dir);
    rememberDialogDir(path.dirname(r.filePaths[0]));
    return r.filePaths;
  });

  handle("folder:dropped", async (p) => {
    try {
      if (!p || !(await fsp.stat(p)).isDirectory()) return null;
    } catch {
      return null;
    }
    approvedDirs.add(p);
    return p;
  });

  const scanOptions = () => ({ git: store.get().gitEnabled !== false });

  handle("projects:scan", () =>
    scanService.scan(store.get().roots, scanOptions()),
  );

  handle("projects:refresh", (request) => {
    const known = Array.isArray(request && request.known) ? request.known : [];
    const changes = Array.isArray(request && request.changes)
      ? request.changes
      : [];
    return scanService.refresh(
      { roots: store.get().roots, known, changes },
      scanOptions(),
    );
  });

  handle("shell:open-remote", (url) =>
    attempt(async () => {
      const web = normalizeRemote(url);
      if (!web) return { ok: false, error: "No repository URL" };
      await shell.openExternal(web);
      return { url: web };
    }),
  );

  // Capture live-site screenshots to use as thumbnails (main process only).
  handle("thumbs:get", async (items) => {
    if (store.get().captureScreenshots === false)
      return { ok: false, disabled: true };
    const thumbs = {};
    for (const it of (Array.isArray(items) ? items : []).slice(0, 10)) {
      if (!it || !it.path || typeof it.url !== "string") continue;
      if (!/^https?:\/\//i.test(it.url)) continue;
      const file = thumbPathFor(screenshotDir(), it.url);
      try {
        const st = await fsp.stat(file);
        if (Date.now() - st.mtimeMs < SCREENSHOT_TTL) {
          thumbs[it.path] = file;
          continue;
        }
      } catch {
        /* not cached yet */
      }
      const r = await captureSite(it.url, file);
      if (r && r.ok && r.file) thumbs[it.path] = r.file;
    }
    return { ok: true, thumbs };
  });

  handle("thumbs:clear", () =>
    attempt(async () => {
      await fsp.rm(screenshotDir(), { recursive: true, force: true });
    }),
  );
}

function registerFileIpc() {
  handle("fs:create-folder", ({ parentPath, name }) =>
    attempt(async () => {
      const full = safeJoin(assertAllowed(parentPath), name);
      await fsp.mkdir(full);
      return { path: full };
    }),
  );

  handle("fs:create-file", ({ dirPath, name, content }) =>
    attempt(async () => {
      const full = safeJoin(assertAllowed(dirPath), name);
      await fsp.writeFile(full, content || "", { flag: "wx" });
      return { path: full };
    }),
  );

  handle("fs:create-project", ({ parentPath, name }) =>
    attempt(async () => {
      const full = safeJoin(assertAllowed(parentPath), name);
      await fsp.mkdir(full);
      await fsp.writeFile(path.join(full, "README.md"), `# ${name}\n\n`, {
        flag: "wx",
      });
      return { path: full };
    }),
  );

  handle("fs:rename", ({ targetPath, newName }) =>
    attempt(async () => {
      const from = assertAllowed(targetPath);
      const dest = safeJoin(path.dirname(from), newName);
      await renameNoClobber(from, dest);
      approveRelocated(from, dest);
      return { path: dest };
    }),
  );

  handle("fs:move", ({ targetPath }) =>
    attempt(async () => {
      const from = assertAllowed(targetPath);
      const r = await dialog.showOpenDialog(mainWindow, {
        title: "Move to…",
        buttonLabel: "Move here",
        defaultPath: lastDialogDir(),
        properties: ["openDirectory"],
      });
      if (r.canceled || !r.filePaths.length)
        return { ok: false, canceled: true };
      rememberDialogDir(r.filePaths[0]);
      const dest = path.join(r.filePaths[0], path.basename(from));
      await moveNoClobber(from, dest);
      approveRelocated(from, dest);
      return { path: dest };
    }),
  );

  handle("fs:trash", (targetPath) =>
    attempt(async () => {
      await shell.trashItem(assertAllowed(targetPath));
    }),
  );
}

function registerShellIpc() {
  handle("clipboard:write", (text) =>
    attempt(async () => {
      await clipboard.writeText(String(text == null ? "" : text));
    }),
  );

  handle("editor:detect", async () =>
    (await detectEditors({ fresh: true })).map((x) => ({
      id: x.id,
      name: x.name,
    })),
  );

  // The editor and any custom command come from saved settings, not the page.
  handle("editor:open", (dir) =>
    attempt(async () => {
      await assertAllowedDir(dir);
      const s = store.get();
      return openInEditor(dir, s.editor, s.editorCommand);
    }),
  );

  // Folders only: opening a file this way could run a program.
  handle("shell:open-path", (p) =>
    attempt(async () => {
      const error = await shell.openPath(await assertAllowedDir(p));
      if (error) return { ok: false, error };
    }),
  );

  handle("shell:reveal", (p) =>
    attempt(async () => {
      shell.showItemInFolder(assertAllowed(p));
    }),
  );

  handle("shell:open-terminal", (p) =>
    attempt(async () => openTerminal(await assertAllowedDir(p))),
  );

  handle("shell:open-external", (url) =>
    attempt(async () => {
      const u = String(url || "");
      if (!/^https?:\/\//i.test(u)) return { ok: false, error: "Invalid URL" };
      await shell.openExternal(u);
    }),
  );
}

function registerAppIpc() {
  handle("app:info", () => ({
    name: app.getName(),
    version: app.getVersion(),
    packaged: app.isPackaged,
  }));

  const installedOnly = () => ({
    ok: false,
    error: "Updates are only available in the installed app",
  });

  handle("update:check", async () => {
    if (!app.isPackaged) return installedOnly();
    return attempt(async () => {
      const r = await getUpdater().checkForUpdates();
      return {
        version: (r && r.updateInfo && r.updateInfo.version) || null,
      };
    });
  });

  handle("update:download", async () => {
    if (!app.isPackaged) return installedOnly();
    return attempt(async () => {
      await getUpdater().downloadUpdate();
    });
  });

  handle("update:install", () => {
    if (!app.isPackaged) return installedOnly();
    isQuitting = true;
    setImmediate(() => getUpdater().quitAndInstall());
    return { ok: true };
  });

  listen("window:minimize", () => mainWindow.minimize());
  listen("window:maximize", () => {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  listen("window:close", () => mainWindow.close());
  handle("window:is-maximized", () => mainWindow.isMaximized());
}

// ---------- local:// images ----------
// Serves only images, and only from project folders or the screenshot cache.
async function serveImage(request) {
  try {
    const url = new URL(request.url);
    const file = path.resolve(
      decodeURIComponent(url.pathname.replace(/^\//, "")),
    );
    const type = MIME[path.extname(file).toLowerCase()];
    if (!type || !isInsideAny([...allowedBases(), screenshotDir()], file))
      return new Response("Forbidden", { status: 403 });

    const served = await imageCache.thumbnailFor(file);
    const res = await net.fetch(pathToFileURL(served).toString());
    return new Response(res.body, {
      headers: {
        "Content-Type":
          served === file ? type : MIME[path.extname(served).toLowerCase()],
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

// ---------- Hardening ----------
function hardenSessions() {
  // The app's own page needs no web permissions.
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) =>
    done(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
}

app.on("web-contents-created", (event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (e) => e.preventDefault());
});

// Theme values needed before the page can read its settings.
function startupAppearance() {
  const s = store.get();
  const dark =
    s.theme === "dark" ||
    ((!s.theme || s.theme === "system") && nativeTheme.shouldUseDarkColors);
  return { theme: dark ? "dark" : "light", accent: s.accent || "blue" };
}

function createWindow() {
  const look = startupAppearance();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 920,
    minHeight: 600,
    frame: false,
    show: false,
    backgroundColor: look.theme === "dark" ? "#0f1117" : "#e9ebf4",
    title: "Projects",
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      additionalArguments: [
        `--initial-theme=${look.theme}`,
        `--initial-accent=${look.accent.replace(/[^a-z]/g, "")}`,
      ],
    },
  });

  // In development the running program is electron.exe, so name the taskbar
  // icon explicitly. The installed app already has it inside its own .exe.
  if (!app.isPackaged) {
    mainWindow.setAppDetails({
      appId: APP_ID,
      appIconPath: APP_ICON,
      appIconIndex: 0,
    });
  }

  // The window only ever shows the app's own page (reloading it is allowed).
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!isAppUrl(url)) e.preventDefault();
  });

  // Without a menu there is no developer-tools shortcut, so add one for dev.
  if (!app.isPackaged) {
    mainWindow.webContents.on("before-input-event", (e, input) => {
      if (input.type === "keyDown" && input.key === "F12")
        mainWindow.webContents.toggleDevTools();
    });
  }

  mainWindow.loadFile(APP_PAGE);
  mainWindow.once("ready-to-show", () => mainWindow.show());

  mainWindow.on("maximize", () =>
    sendToRenderer("window:maximized-changed", true),
  );
  mainWindow.on("unmaximize", () =>
    sendToRenderer("window:maximized-changed", false),
  );

  // Deliver any file changes that arrived while the window was out of sight.
  mainWindow.on("show", () => changeBatcher.resume());
  mainWindow.on("restore", () => changeBatcher.resume());

  // Close to tray, but only when a tray actually exists — otherwise closing
  // would hide the window with no way to bring it back.
  mainWindow.on("close", (e) => {
    if (!isQuitting && store.get().closeToTray && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

if (isPrimaryInstance) {
  app.whenReady().then(() => {
    store = createSettingsStore(
      path.join(app.getPath("userData"), "settings.json"),
    );
    imageCache = createImageCache(
      path.join(app.getPath("userData"), "image-cache"),
    );

    hardenSessions();
    protocol.handle("local", serveImage);
    registerSettingsIpc();
    registerProjectIpc();
    registerFileIpc();
    registerShellIpc();
    registerAppIpc();
    createWindow();
    createTray();
    registerShortcuts();
    projectWatcher.start(store.get().roots);
    initUpdater();
    setTimeout(() => imageCache.prune(), 15000);

    nativeTheme.on("updated", () => {
      sendToRenderer(
        "theme:system-changed",
        nativeTheme.shouldUseDarkColors ? "dark" : "light",
      );
    });
  });
}

app.on("before-quit", () => {
  isQuitting = true;
});
app.on("will-quit", () => {
  projectWatcher.stop();
  scanService.stop();
  if (app.isReady()) globalShortcut.unregisterAll();
});
app.on("window-all-closed", () => app.quit());
