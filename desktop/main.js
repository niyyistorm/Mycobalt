const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn, execFileSync } = require('child_process');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.custom.cobalt');
}

let apiProcess = null;
let uiServer = null;
let mainWindow = null;
let logStream = null;
let isQuitting = false;
let apiExitInfo = { exited: false, code: null, signal: null, error: null };
const recentApiErrors = [];
const pendingDownloadFilenames = new Map();
const activeFolderDownloads = new Map();

const API_PORT = 9000;
const UI_PORT = 9001;

const basePath = app.isPackaged
  ? process.resourcesPath
  : path.join(__dirname, '..');

const DOWNLOAD_EXT_RE = /\.(mp4|webm|mkv|mov|avi|mp3|m4a|ogg|opus|wav|flac|gif|jpg|jpeg|png|webp)$/i;

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function initLogger() {
  if (logStream) return;
  try {
    const logPath = path.join(app.getPath('userData'), 'cobalt-api.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: 'w' });
  } catch {}
}

function writeLog(line) {
  const entry = `[${new Date().toISOString()}] ${line}\n`;
  if (logStream) {
    try { logStream.write(entry); } catch {}
  }
}

function getAppIconPath() {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icons', 'icon.ico'),
        path.join(process.resourcesPath, 'icons', 'icon.png'),
      ]
    : [
        path.join(__dirname, 'build', 'icon.ico'),
        path.join(__dirname, 'build', 'icon.png'),
      ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function recordErrorLine(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return;
  if (/EnvHttpProxyAgent is experimental|--trace-warnings/i.test(trimmed)) {
    return;
  }
  recentApiErrors.push(trimmed);
  if (recentApiErrors.length > 20) recentApiErrors.shift();
}

function sanitizeFilename(name) {
  return String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/, '')
    .trim();
}

function getPrefsPath() {
  return path.join(app.getPath('userData'), 'desktop-prefs.json');
}

function loadPrefs() {
  try {
    return JSON.parse(fs.readFileSync(getPrefsPath(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  try {
    const next = { ...loadPrefs(), ...patch };
    fs.mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
    fs.writeFileSync(getPrefsPath(), JSON.stringify(next, null, 2));
  } catch {}
}

function getUniqueFilePath(folderPath, desiredName) {
  const clean = sanitizeFilename(desiredName) || 'cobalt_video.mp4';
  const ext = path.extname(clean) || '.mp4';
  const stem = path.basename(clean, path.extname(clean)) || 'cobalt_video';

  let candidate = path.join(folderPath, `${stem}${ext}`);
  let idx = 1;
  while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.part`)) {
    candidate = path.join(folderPath, `${stem} (${idx})${ext}`);
    idx++;
  }
  return candidate;
}

function parseContentDispositionFilename(header) {
  if (!header) return null;
  const utf8Match = header.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try { return decodeURIComponent(utf8Match[1].trim()); } catch {}
  }
  const plainMatch = header.match(/filename="?([^";\r\n]+)"?/i);
  return plainMatch?.[1]?.trim() || null;
}

function sendDownloadProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cobalt-download-progress', payload);
  }
}

function isLikelyDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    if (
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      String(parsed.port || API_PORT) === String(API_PORT) &&
      parsed.pathname === '/tunnel'
    ) {
      return true;
    }
    return DOWNLOAD_EXT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function triggerInAppDownload(url, filename) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return;
  } catch {
    return;
  }

  if (filename) {
    const cleanName = sanitizeFilename(filename);
    if (cleanName) {
      pendingDownloadFilenames.set(url, {
        filename: cleanName,
        expiresAt: Date.now() + 60_000,
      });
    }
  }

  writeLog(`[download] starting in-app download: ${url}`);
  mainWindow.webContents.downloadURL(url);
}

function isApiHealthy() {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: API_PORT,
        path: '/',
        timeout: 1500,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(false);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(Boolean(data && data.cobalt));
          } catch {
            resolve(false);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => {
      resolve(false);
    });
  });
}

function startCobaltApi() {
  const apiDir = path.join(basePath, 'api');
  const apiEntry = path.join(apiDir, 'src', 'cobalt.js');
  const nodeBin = app.isPackaged
    ? path.join(process.resourcesPath, 'node', 'node.exe')
    : 'node';

  apiExitInfo = { exited: false, code: null, signal: null, error: null };
  recentApiErrors.length = 0;

  if (!fs.existsSync(apiEntry)) {
    const msg = `Missing API entrypoint: ${apiEntry}`;
    writeLog(msg);
    recordErrorLine(msg);
    apiExitInfo = { exited: true, code: 1, signal: null, error: new Error(msg) };
    return;
  }

  if (app.isPackaged && !fs.existsSync(nodeBin)) {
    const msg = `Missing bundled Node binary: ${nodeBin}`;
    writeLog(msg);
    recordErrorLine(msg);
    apiExitInfo = { exited: true, code: 1, signal: null, error: new Error(msg) };
    return;
  }

  const childEnv = {
    ...process.env,
    API_URL: `http://127.0.0.1:${API_PORT}`,
    API_PORT: String(API_PORT),
    API_LISTEN_ADDRESS: '127.0.0.1',
    CORS_WILDCARD: '1',
    RATELIMIT_MAX: '200',
    TUNNEL_RATELIMIT_MAX: '400',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.NODE_OPTIONS;

  writeLog(`Starting Cobalt API: "${nodeBin}" "${apiEntry}" (cwd: "${apiDir}", packaged: ${app.isPackaged})`);

  apiProcess = spawn(nodeBin, [apiEntry], {
    cwd: apiDir,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  apiProcess.stdout.on('data', (d) => {
    const text = d.toString();
    process.stdout.write(`[API] ${text}`);
    writeLog(`[API] ${text.trimEnd()}`);
  });

  apiProcess.stderr.on('data', (d) => {
    const text = d.toString();
    process.stderr.write(`[API ERR] ${text}`);
    writeLog(`[API ERR] ${text.trimEnd()}`);
    recordErrorLine(text);
  });

  apiProcess.on('error', (err) => {
    writeLog(`[API SPAWN ERR] ${err.message}`);
    recordErrorLine(err.message);
    apiExitInfo = { exited: true, code: 1, signal: null, error: err };
  });

  apiProcess.on('exit', (code, signal) => {
    writeLog(`[API EXIT] code=${code} signal=${signal}`);
    apiExitInfo = { exited: true, code, signal, error: null };
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      console.error(`[API] exited unexpectedly (code=${code}, signal=${signal})`);
    }
  });
}

function stopCobaltApi() {
  const proc = apiProcess;
  apiProcess = null;
  if (!proc || proc.killed || proc.exitCode !== null) return;

  writeLog(`Stopping Cobalt API (pid=${proc.pid})`);

  if (process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch {}
  }

  try {
    proc.kill('SIGTERM');
  } catch {}
}

function startWebServer() {
  return new Promise((resolve, reject) => {
    const serverApp = express();
    const webBuildDir = path.join(basePath, 'web', 'build');

    if (!fs.existsSync(webBuildDir)) {
      reject(new Error(`Missing web build directory: ${webBuildDir}`));
      return;
    }

    // Required headers so ffmpeg.wasm (SharedArrayBuffer) can run in the browser
    serverApp.use((req, res, next) => {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      next();
    });

    serverApp.use(express.static(webBuildDir));
    uiServer = serverApp.listen(UI_PORT, '127.0.0.1', () => {
      writeLog(`UI server listening on http://127.0.0.1:${UI_PORT}`);
      resolve();
    });
    uiServer.on('error', reject);
  });
}

async function waitForApi(timeoutMs = 45_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await isApiHealthy()) {
      writeLog(`Cobalt API healthy after ${Date.now() - startedAt}ms`);
      return true;
    }
    if (apiExitInfo.exited) {
      writeLog(`Cobalt API exited early after ${Date.now() - startedAt}ms (code=${apiExitInfo.code}, signal=${apiExitInfo.signal})`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const finalOk = await isApiHealthy();
  if (!finalOk) {
    writeLog(`Cobalt API health check timed out after ${Date.now() - startedAt}ms`);
  }
  return finalOk;
}

function setupDownloadHandling(win) {
  win.webContents.session.on('will-download', (_event, item) => {
    const now = Date.now();
    for (const [k, v] of pendingDownloadFilenames.entries()) {
      if (v.expiresAt < now) pendingDownloadFilenames.delete(k);
    }

    let chosenFilename = null;
    for (const candidateUrl of [...item.getURLChain(), item.getURL()]) {
      const pending = pendingDownloadFilenames.get(candidateUrl);
      if (pending) {
        chosenFilename = pending.filename;
        pendingDownloadFilenames.delete(candidateUrl);
        break;
      }
    }

    const effectiveName = sanitizeFilename(chosenFilename || item.getFilename());
    if (effectiveName) {
      item.setSaveDialogOptions({
        defaultPath: path.join(app.getPath('downloads'), effectiveName),
      });
    }

    item.once('done', (_doneEvent, state) => {
      writeLog(`[download] finished state=${state} file=${item.getSavePath() || effectiveName}`);
    });
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${UI_PORT}`)) {
      return { action: 'allow' };
    }

    if (isLikelyDownloadUrl(url)) {
      triggerInAppDownload(url);
      return { action: 'deny' };
    }

    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`http://127.0.0.1:${UI_PORT}`)) {
      return;
    }
    event.preventDefault();
    if (isLikelyDownloadUrl(url)) {
      triggerInAppDownload(url);
    } else {
      shell.openExternal(url);
    }
  });
}

async function createWindow() {
  initLogger();

  const alreadyRunning = await isApiHealthy();
  if (!alreadyRunning) {
    startCobaltApi();
  } else {
    writeLog(`Cobalt API already listening on http://127.0.0.1:${API_PORT}`);
  }

  try {
    await startWebServer();
  } catch (err) {
    stopCobaltApi();
    dialog.showErrorBox(
      'MyCobalt - UI Server Error',
      `Failed to start local UI server on 127.0.0.1:${UI_PORT}.\n\n${err.message}`
    );
    app.quit();
    return;
  }

  let apiReady = alreadyRunning || (await waitForApi(45_000));
  if (!apiReady && apiExitInfo.exited) {
    writeLog('Retrying Cobalt API startup once after transient early exit...');
    stopCobaltApi();
    await new Promise((r) => setTimeout(r, 1000));
    startCobaltApi();
    apiReady = await waitForApi(30_000);
  }
  if (!apiReady) {
    stopCobaltApi();
    if (uiServer) {
      try { uiServer.close(); } catch {}
      uiServer = null;
    }
    const logPath = path.join(app.getPath('userData'), 'cobalt-api.log');
    const detail = recentApiErrors.slice(-6).join('\n') || 'Backend did not respond on http://127.0.0.1:9000.';
    dialog.showErrorBox(
      'MyCobalt - Backend Startup Failed',
      `Could not start local Cobalt API on 127.0.0.1:${API_PORT}.\n\n${detail}\n\nLog file: ${logPath}`
    );
    app.quit();
    return;
  }

  const iconPath = getAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1150,
    height: 780,
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (iconPath && typeof mainWindow.setIcon === 'function') {
    try { mainWindow.setIcon(iconPath); } catch {}
  }

  setupDownloadHandling(mainWindow);
  mainWindow.loadURL(`http://127.0.0.1:${UI_PORT}`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.on('cobalt-download-url', (_event, payload) => {
  if (payload && typeof payload.url === 'string') {
    triggerInAppDownload(payload.url, payload.filename);
  }
});

function getDownloadPrefsResponse() {
  const prefs = loadPrefs();
  const validDefault = prefs.defaultDownloadFolder && fs.existsSync(prefs.defaultDownloadFolder)
    ? prefs.defaultDownloadFolder
    : null;
  const validLast = prefs.lastDownloadFolder && fs.existsSync(prefs.lastDownloadFolder)
    ? prefs.lastDownloadFolder
    : null;
  return {
    defaultDownloadFolder: validDefault,
    alwaysAskFolder: prefs.alwaysAskFolder !== false,
    lastDownloadFolder: validLast,
  };
}

ipcMain.handle('cobalt-get-app-info', () => ({
  appVersion: app.getVersion(),
  productName: app.getName(),
}));

ipcMain.handle('cobalt-get-download-prefs', () => getDownloadPrefsResponse());

ipcMain.handle('cobalt-pick-default-folder', async () => {
  const current = getDownloadPrefsResponse();
  const defaultPath = current.defaultDownloadFolder || current.lastDownloadFolder || app.getPath('downloads');
  const result = await dialog.showOpenDialog(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
    title: 'Select default download folder',
    defaultPath,
    properties: ['openDirectory', 'createDirectory'],
  });

  if (!result.canceled && result.filePaths?.[0]) {
    const chosen = result.filePaths[0];
    savePrefs({ defaultDownloadFolder: chosen, lastDownloadFolder: chosen });
  }
  return getDownloadPrefsResponse();
});

ipcMain.handle('cobalt-set-always-ask-folder', (_event, alwaysAsk) => {
  savePrefs({ alwaysAskFolder: Boolean(alwaysAsk) });
  return getDownloadPrefsResponse();
});

ipcMain.handle('cobalt-clear-default-folder', () => {
  savePrefs({ defaultDownloadFolder: null, alwaysAskFolder: true });
  return getDownloadPrefsResponse();
});

ipcMain.handle('cobalt-pick-folder', async () => {
  const current = getDownloadPrefsResponse();
  const defaultPath = current.lastDownloadFolder || current.defaultDownloadFolder || app.getPath('downloads');

  const result = await dialog.showOpenDialog(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
    title: 'Select download folder',
    defaultPath,
    properties: ['openDirectory', 'createDirectory'],
  });

  if (result.canceled || !result.filePaths?.[0]) {
    return null;
  }

  const chosen = result.filePaths[0];
  savePrefs({ lastDownloadFolder: chosen });
  return chosen;
});

ipcMain.handle('cobalt-save-to-folder', async (_event, payload) => {
  const { taskId, url, filename, folderPath } = payload || {};
  if (!taskId || !url || !folderPath) {
    return { ok: false, error: 'Missing download parameters' };
  }

  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { ok: false, error: 'Invalid download URL protocol' };
    }
  } catch {
    return { ok: false, error: 'Invalid download URL' };
  }

  const controller = new AbortController();
  activeFolderDownloads.set(taskId, controller);

  let partPath = null;
  let writeStream = null;

  try {
    fs.mkdirSync(folderPath, { recursive: true });
    writeLog(`[folder-download] start task=${taskId} url=${url}`);

    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
      },
    });

    if (!response.ok || !response.body) {
      throw new Error(`Server returned HTTP ${response.status}`);
    }

    const headerFilename = parseContentDispositionFilename(response.headers.get('content-disposition'));
    let urlBasename = null;
    try {
      const base = path.basename(new URL(response.url || url).pathname);
      if (base && base.includes('.')) urlBasename = base;
    } catch {}

    const chosenName = filename || headerFilename || urlBasename || 'video.mp4';
    const targetPath = getUniqueFilePath(folderPath, chosenName);
    partPath = `${targetPath}.part`;

    const contentLength = Number(response.headers.get('content-length'));
    const estimatedLength = Number(response.headers.get('estimated-content-length'));
    const totalBytes = Number.isFinite(contentLength) && contentLength > 0
      ? contentLength
      : (Number.isFinite(estimatedLength) && estimatedLength > 0 ? estimatedLength : 0);

    writeStream = fs.createWriteStream(partPath);
    const reader = response.body.getReader();
    let receivedBytes = 0;
    let lastEmit = 0;

    sendDownloadProgress({ taskId, state: 'downloading', receivedBytes: 0, totalBytes });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      if (!writeStream.write(value)) {
        await new Promise((resolve, reject) => {
          writeStream.once('drain', resolve);
          writeStream.once('error', reject);
        });
      }

      receivedBytes += value.length;
      const now = Date.now();
      if (now - lastEmit >= 120) {
        lastEmit = now;
        sendDownloadProgress({ taskId, state: 'downloading', receivedBytes, totalBytes });
      }
    }

    await new Promise((resolve, reject) => {
      writeStream.once('error', reject);
      writeStream.end(resolve);
    });
    writeStream = null;

    if (receivedBytes === 0) {
      throw new Error('File stream returned 0 bytes');
    }

    fs.renameSync(partPath, targetPath);
    partPath = null;

    const finalFilename = path.basename(targetPath);
    writeLog(`[folder-download] done task=${taskId} bytes=${receivedBytes} path=${targetPath}`);
    sendDownloadProgress({
      taskId,
      state: 'done',
      receivedBytes,
      totalBytes: receivedBytes,
      filePath: targetPath,
      filename: finalFilename,
    });

    return { ok: true, filePath: targetPath, filename: finalFilename, bytes: receivedBytes };
  } catch (err) {
    if (writeStream) {
      try { writeStream.destroy(); } catch {}
    }
    if (partPath && fs.existsSync(partPath)) {
      try { fs.rmSync(partPath, { force: true }); } catch {}
    }
    const cancelled = controller.signal.aborted;
    const message = cancelled ? 'Download cancelled' : (err?.message || String(err));
    writeLog(`[folder-download] ${cancelled ? 'cancelled' : 'failed'} task=${taskId}: ${message}`);
    sendDownloadProgress({
      taskId,
      state: cancelled ? 'cancelled' : 'error',
      error: message,
    });
    return { ok: false, cancelled, error: message };
  } finally {
    activeFolderDownloads.delete(taskId);
  }
});

ipcMain.on('cobalt-cancel-folder-download', (_event, taskId) => {
  const controller = activeFolderDownloads.get(taskId);
  if (controller) {
    try { controller.abort(); } catch {}
  }
});

function isExistingRegularFile(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return false;
  }
  const normalized = path.normalize(targetPath);
  if (!path.isAbsolute(normalized)) {
    return false;
  }
  try {
    return fs.existsSync(normalized) && fs.statSync(normalized).isFile();
  } catch {
    return false;
  }
}

ipcMain.on('cobalt-show-in-folder', (_event, filePath) => {
  if (isExistingRegularFile(filePath) || (typeof filePath === 'string' && filePath && fs.existsSync(filePath))) {
    shell.showItemInFolder(path.normalize(filePath));
  }
});

ipcMain.handle('cobalt-check-files-exist', (_event, filePaths) => {
  const results = {};
  if (!Array.isArray(filePaths)) {
    return results;
  }

  for (const rawPath of filePaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    results[rawPath] = isExistingRegularFile(rawPath);
  }
  return results;
});

ipcMain.handle('cobalt-delete-files', (_event, filePaths) => {
  if (!Array.isArray(filePaths)) {
    return { ok: true, deleted: [], failed: [] };
  }

  const uniquePaths = Array.from(
    new Set(filePaths.filter((p) => typeof p === 'string' && p.trim().length > 0))
  );
  const deleted = [];
  const failed = [];

  for (const rawPath of uniquePaths) {
    const normalized = path.normalize(rawPath);
    if (!path.isAbsolute(normalized)) {
      failed.push({ filePath: rawPath, error: 'Refused to delete non-absolute path' });
      continue;
    }

    try {
      if (!fs.existsSync(normalized)) {
        // Already removed from disk
        continue;
      }
      const stat = fs.statSync(normalized);
      if (!stat.isFile()) {
        failed.push({ filePath: rawPath, error: 'Target path is not a regular file' });
        continue;
      }
      fs.unlinkSync(normalized);
      deleted.push(rawPath);
    } catch (err) {
      failed.push({ filePath: rawPath, error: err?.message || String(err) });
    }
  }

  writeLog(`[files-delete] requested=${uniquePaths.length} deleted=${deleted.length} failed=${failed.length}`);
  return {
    ok: failed.length === 0,
    deleted,
    failed,
  };
});

app.whenReady().then(() => {
  if (singleInstanceLock) {
    createWindow();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  for (const controller of activeFolderDownloads.values()) {
    try { controller.abort(); } catch {}
  }
  activeFolderDownloads.clear();
  stopCobaltApi();
  if (uiServer) {
    try {
      uiServer.closeAllConnections?.();
      uiServer.close();
    } catch {}
    uiServer = null;
  }
});

app.on('will-quit', () => {
  isQuitting = true;
  stopCobaltApi();
  if (logStream) {
    try { logStream.end(); } catch {}
    logStream = null;
  }
});

process.on('exit', () => {
  stopCobaltApi();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
