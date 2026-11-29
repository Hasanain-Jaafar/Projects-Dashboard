'use strict';

// Offscreen screenshot capture for live-project thumbnails.
// Runs entirely in the main process using Electron's own renderer — no extra
// dependencies. Each capture happens in a sandboxed, node-less window.
// The pages are untrusted: they get no permissions, downloads, pop-ups or
// dialogs, and cannot navigate away from the site that was asked for.

const { BrowserWindow, session } = require('electron');
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const PARTITION = 'thumb-capture'; // in memory only, nothing is kept on disk

function thumbPathFor(dir, url) {
  const hash = crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 16);
  return path.join(dir, hash + '.png');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const isWebUrl = (url) => /^https?:\/\//i.test(url);

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

let captureSession = null;

function getCaptureSession() {
  if (captureSession) return captureSession;
  captureSession = session.fromPartition(PARTITION);
  captureSession.setPermissionRequestHandler((wc, permission, done) => done(false));
  captureSession.setPermissionCheckHandler(() => false);
  captureSession.on('will-download', (event) => event.preventDefault());
  return captureSession;
}

async function captureSite(url, file, opts) {
  opts = opts || {};
  const timeout = opts.timeout || 20000;
  const settle = opts.settle || 1600;
  const width = opts.width || 1280;
  const height = opts.height || 800;
  const outWidth = opts.outWidth || 640;

  return new Promise((resolve) => {
    let settled = false;
    let capturing = false;
    let win = null;
    let timer = null;

    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
      resolve(result);
    };

    timer = setTimeout(() => done({ ok: false, error: 'Timed out' }), timeout);

    try {
      win = new BrowserWindow({
        show: false,
        width,
        height,
        webPreferences: {
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: true,
          images: true,
          disableDialogs: true,
          session: getCaptureSession()
        }
      });
    } catch (err) {
      done({ ok: false, error: err.message });
      return;
    }

    const contents = win.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));

    // Server redirects may leave the origin (www, https), but only to the web.
    contents.on('will-redirect', (event, target) => {
      if (!isWebUrl(target)) event.preventDefault();
    });
    // The page itself may only navigate within the site it is on.
    contents.on('will-navigate', (event, target) => {
      if (!isWebUrl(target) || !sameOrigin(contents.getURL(), target)) event.preventDefault();
    });

    contents.on('did-fail-load', (e, code, desc, failedUrl, isMainFrame) => {
      if (isMainFrame === false) return;
      done({ ok: false, error: desc || ('HTTP ' + code) });
    });

    contents.on('did-finish-load', async () => {
      if (capturing || settled) return;
      capturing = true;
      try {
        await delay(settle);
        if (settled) return;
        const img = await contents.capturePage();
        if (!img || img.isEmpty()) {
          done({ ok: false, error: 'Empty capture' });
          return;
        }
        const size = img.getSize();
        const sized = outWidth && size.width > outWidth ? img.resize({ width: outWidth }) : img;
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, sized.toPNG());
        done({ ok: true, file });
      } catch (err) {
        done({ ok: false, error: err.message });
      }
    });

    win.loadURL(url).catch((err) => done({ ok: false, error: err.message }));
  });
}

module.exports = { thumbPathFor, captureSite };
