"use strict";

// Runs sandboxed: only the "electron" module may be required here.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Convert an absolute filesystem path into a URL served by the main process.
const assetUrl = (p) => "local://asset/" + encodeURIComponent(p);

// A value the main process passed on the command line.
const argValue = (name) => {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
};

contextBridge.exposeInMainWorld("api", {
  assetUrl,

  initialAppearance: {
    theme: argValue("initial-theme"),
    accent: argValue("initial-accent"),
  },

  // Settings: send only what changed, the main process merges it.
  getSettings: () => ipcRenderer.invoke("settings:get"),
  updateSettings: (patch) => ipcRenderer.invoke("settings:update", patch),
  getSettingsWarning: () => ipcRenderer.invoke("settings:warning"),
  exportSettings: () => ipcRenderer.invoke("settings:export"),
  importSettings: () => ipcRenderer.invoke("settings:import"),

  // Scanning
  chooseFolder: (multi) => ipcRenderer.invoke("folder:choose", multi),
  scan: () => ipcRenderer.invoke("projects:scan"),
  refreshProjects: (request) => ipcRenderer.invoke("projects:refresh", request),

  // Clipboard
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),

  // Filesystem
  createFolder: (parentPath, name) =>
    ipcRenderer.invoke("fs:create-folder", { parentPath, name }),
  createFile: (dirPath, name, content) =>
    ipcRenderer.invoke("fs:create-file", { dirPath, name, content }),
  createProject: (parentPath, name) =>
    ipcRenderer.invoke("fs:create-project", { parentPath, name }),
  renamePath: (targetPath, newName) =>
    ipcRenderer.invoke("fs:rename", { targetPath, newName }),
  movePath: (targetPath) => ipcRenderer.invoke("fs:move", { targetPath }),
  trashPath: (targetPath) => ipcRenderer.invoke("fs:trash", targetPath),

  // Projects
  openRemote: (url) => ipcRenderer.invoke("shell:open-remote", url),
  captureThumbs: (items) => ipcRenderer.invoke("thumbs:get", items),
  clearThumbs: () => ipcRenderer.invoke("thumbs:clear"),

  // Editors
  detectEditors: () => ipcRenderer.invoke("editor:detect"),
  openInEditor: (dir) => ipcRenderer.invoke("editor:open", dir),

  // Events
  onSystemThemeChange: (cb) =>
    ipcRenderer.on("theme:system-changed", (e, v) => cb(v)),
  onProjectsChanged: (cb) =>
    ipcRenderer.on("projects:changed", (e, v) => cb(v)),

  // App info & auto-update
  getAppInfo: () => ipcRenderer.invoke("app:info"),
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onUpdateStatus: (cb) => ipcRenderer.on("update:status", (e, v) => cb(v)),

  // Drag & drop: the real path is read here from a real dropped file, so the
  // page cannot make one up.
  addDroppedFolder: (file) =>
    ipcRenderer.invoke("folder:dropped", webUtils.getPathForFile(file)),

  // Shell
  openPath: (p) => ipcRenderer.invoke("shell:open-path", p),
  revealInExplorer: (p) => ipcRenderer.invoke("shell:reveal", p),
  openInTerminal: (p) => ipcRenderer.invoke("shell:open-terminal", p),
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),

  // Window controls
  windowMinimize: () => ipcRenderer.send("window:minimize"),
  windowToggleMaximize: () => ipcRenderer.send("window:maximize"),
  windowClose: () => ipcRenderer.send("window:close"),
  windowIsMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  onWindowMaximizedChange: (cb) =>
    ipcRenderer.on("window:maximized-changed", (e, v) => cb(v)),
});
