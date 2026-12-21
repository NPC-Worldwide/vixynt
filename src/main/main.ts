import { app, BrowserWindow, ipcMain, dialog, protocol, shell } from 'electron';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawn, execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { Readable } from 'node:stream';
import { loadVixyntConfig, VIXYNT_HOME } from './vixyntrc.js';
import { isCliInvocation, runCli } from './cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const IS_DEV = process.env.NODE_ENV === 'development' || process.argv.includes('--dev');
const ICON_PATH = path.join(__dirname, '..', 'vixynt.png');
const BACKEND_PORT = IS_DEV ? '7140' : '5140';
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

// ─────────────────────────────────────────────────────────────────────────────
// Backend supervisor
//
// Vixynt talks to an npcpy Flask backend over HTTP for all image/video work.
// Historically nothing started that backend, so a dead port produced a silent
// failure: the model list came back empty and generation returned an opaque
// "fetch failed". This supervises the process and keeps the state observable.
// ─────────────────────────────────────────────────────────────────────────────

type BackendState = {
  status: 'stopped' | 'starting' | 'ready' | 'failed';
  pid: number | null;
  port: string;
  error: string | null;
  lastChecked: number;
};

const backendState: BackendState = {
  status: 'stopped',
  pid: null,
  port: BACKEND_PORT,
  error: null,
  lastChecked: 0,
};

let backendProc: any = null;
let backendLog: string[] = [];

function logBackend(msg: string) {
  const line = `[backend] ${msg}`;
  console.log(line);
  backendLog.push(line);
  if (backendLog.length > 200) backendLog.shift();
}

function appendBackendLog(chunk: any) {
  const text = chunk.toString();
  for (const line of text.split('\n')) {
    if (line.trim()) logBackend(line.trimEnd());
  }
}

function configuredBackendPython(): string | null {
  // Vixynt reads BACKEND_PYTHON_PATH from its own config file, ~/.vixyntrc,
  // and nothing else. If that file is missing, loadVixyntConfig seeds it with
  // a commented template so a fresh install self-documents.
  return loadVixyntConfig().backendPythonPath;
}

// Finder/Dock launches do not inherit the shell's pyenv PATH. Prefer the
// explicit VIXYNT_PYTHON override, then ~/.vixyntrc, before PATH.
function resolveBackendPython(): string {
  const override = process.env.VIXYNT_PYTHON;
  if (override) {
    const pythonPath = override.replace(/^~(?=\/|$)/, os.homedir());
    if (path.isAbsolute(pythonPath) && !fs.existsSync(pythonPath)) {
      throw new Error(`VIXYNT_PYTHON does not exist: ${pythonPath}`);
    }
    return pythonPath;
  }
  return configuredBackendPython() || 'python3';
}

async function probeBackend(timeoutMs = 1500): Promise<{ ok: boolean; detail: string }> {
  try {
    // Health is lightweight and does not make model discovery a startup gate.
    const res = await fetch(`${BACKEND_URL}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    return { ok: true, detail: 'reachable' };
  } catch (e: any) {
    const cause = e?.cause?.code || e?.code || e?.name || 'unknown';
    return { ok: false, detail: `${cause} on ${BACKEND_URL}` };
  }
}

let backendStartPromise: Promise<BackendState> | null = null;

async function startBackend(): Promise<BackendState> {
  // Model discovery, the status button, and app startup may all request a
  // start. They must await the same process instead of spawning duplicates.
  if (backendStartPromise) return backendStartPromise;
  backendStartPromise = launchBackend().finally(() => { backendStartPromise = null; });
  return backendStartPromise;
}

async function launchBackend(): Promise<BackendState> {

  backendState.status = 'starting';
  backendState.error = null;
  logBackend(`starting on port ${BACKEND_PORT}`);

  // If something is already listening (e.g. a backend the user started by
  // hand in another terminal), adopt it instead of spawning a second one.
  const existing = await probeBackend();
  if (existing.ok) {
    backendState.status = 'ready';
    backendState.error = null;
    logBackend(`adopted existing backend (${existing.detail})`);
    return backendState;
  }
  logBackend(`no backend yet (${existing.detail}), spawning`);

  let python: string;
  try {
    python = resolveBackendPython();
  } catch (e: any) {
    backendState.status = 'failed';
    backendState.error = e.message;
    logBackend(`FAILED: ${backendState.error}`);
    return backendState;
  }
  logBackend(`using python: ${python}`);

  // npcpy.serve only touches DB_PATH lazily (on the first request that reads
  // or writes history) and never creates its parent directory. Ensure it
  // exists so the first generation doesn't hit an uncreateable sqlite file.
  const dbDir = VIXYNT_HOME;
  try { fs.mkdirSync(dbDir, { recursive: true }); } catch {}

  // Resolve npcpy through the selected interpreter, never through a script
  // inside app.asar (Python cannot open files inside the ASAR archive).
  const workspace = IS_DEV ? process.cwd() : os.homedir();
  const args = [
    '-m', 'npcpy.serve', '--host', '127.0.0.1', '--port', BACKEND_PORT,
    '--dir', workspace, '--db-path', path.join(dbDir, 'vixynt.db'),
  ];

  try {
    backendProc = spawn(python, args, {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: os.homedir(),
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (e: any) {
    backendState.status = 'failed';
    backendState.error = `spawn failed: ${e.message}`;
    logBackend(`FAILED: ${backendState.error}`);
    return backendState;
  }

  backendState.pid = backendProc.pid ?? null;
  logBackend(`spawned pid ${backendState.pid}: ${python} ${args.join(' ')}`);

  backendProc.stdout?.on('data', appendBackendLog);
  backendProc.stderr?.on('data', appendBackendLog);

  backendProc.on('error', (err: Error) => {
    backendState.status = 'failed';
    backendState.error = `process error: ${err.message}`;
    logBackend(`FAILED: ${backendState.error}`);
  });

  const proc = backendProc;
  proc.on('exit', (code: number | null, signal: string | null) => {
    logBackend(`exited code=${code} signal=${signal}`);
    // A late exit from an older process must not clear a newer one's PID.
    if (backendProc === proc) backendProc = null;
    if (backendState.pid === proc.pid) backendState.pid = null;
    if (backendState.status !== 'stopped') {
      // Only treat as failure if we had not yet become ready; otherwise it is
      // a normal shutdown.
      if (backendState.status !== 'ready') {
        backendState.status = 'failed';
        backendState.error = backendLog.slice(-6).join(' | ') || `backend exited (code ${code})`;
      } else {
        backendState.status = 'stopped';
      }
    }
  });

  // Poll for readiness. Flask takes a few seconds to import npcpy + litellm.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1000));
    if ((backendState.status as BackendState['status']) === 'failed') return backendState;
    const probe = await probeBackend();
    if (probe.ok) {
      backendState.status = 'ready';
      backendState.lastChecked = Date.now();
      logBackend(`READY (${probe.detail})`);
      return backendState;
    }
  }

  backendState.status = 'failed';
  backendState.error =
    `Backend did not become ready within 60s. Last log lines: ` +
    (backendLog.slice(-8).join(' | ') || '(no output)');
  logBackend(`FAILED: ${backendState.error}`);
  return backendState;
}

function stopBackend() {
  const proc = backendProc;
  backendProc = null;
  backendState.status = 'stopped';
  backendState.pid = null;
  if (proc?.pid) {
    logBackend(`stopping pid ${proc.pid}`);
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: 'ignore' });
      } else {
        // The backend is its own process-group leader; stop the whole group.
        process.kill(-proc.pid, 'SIGTERM');
      }
    } catch {}
  }
}

if (process.platform === 'linux') {
  app.setName('Vixynt');
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'media',
  privileges: { standard: true, supportFetchAPI: true, stream: true, secure: true, corsEnabled: true }
}]);

// Window control IPC handlers
let mainWindow: BrowserWindow | null = null;

ipcMain.on('window-minimize', () => {
  mainWindow?.minimize();
});

ipcMain.on('window-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
});

ipcMain.on('window-close', () => {
  mainWindow?.close();
});

ipcMain.handle('window-is-maximized', () => {
  return mainWindow?.isMaximized() ?? false;
});

function createWindow() {
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 12, y: 8 } } : {}),
    ...(fs.existsSync(ICON_PATH) ? { icon: ICON_PATH } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  });
  mainWindow = win;

  // Track maximize state changes
  win.on('maximize', () => {
    win.webContents.send('window-state-changed', { isMaximized: true });
  });
  win.on('unmaximize', () => {
    win.webContents.send('window-state-changed', { isMaximized: false });
  });

  if (IS_DEV) { win.loadURL('http://localhost:7340'); win.webContents.openDevTools(); }
  else { win.loadFile(path.join(__dirname, '../dist/index.html')); }
}

// CLI vs GUI happens before any window work. Our generation flags (-p, --ref,
// ...) are not Chromium switches and are consumed by our own parser below; the
// only Chromium switches we must ignore arrive prefixed in cliArgv's filter.
const IS_CLI = isCliInvocation(process.argv);

if (IS_CLI) {
  // Give the headless run a predictable home for app data (no window).
  app.commandLine.appendSwitch('no-sandbox');
  const code = (async () => {
    try {
      return await runCli(
        process.argv,
        { url: BACKEND_URL, start: startBackend, stop: stopBackend },
        (msg) => logBackend(msg),
      );
    } catch (e: any) {
      console.error(`vixynt: ${e?.message || e}`);
      return 1;
    }
  })();
  app.whenReady().then(async () => {
    const exitCode = await code;
    stopBackend();
    app.exit(exitCode);
  });
} else
app.whenReady().then(async () => {
  protocol.registerFileProtocol('media', (request, callback) => {
    const url = request.url.replace('media://', '');
    try { callback(decodeURIComponent(url)); } catch (err) { console.error(err); }
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

  // Bring the backend up alongside the window so the model list and
  // generation work without the user starting a server by hand.
  startBackend().then((state) => {
    mainWindow?.webContents.send('backend-status-changed', state);
  });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => stopBackend());

function expandHomeDir(filePath: string): string {
  if (filePath.startsWith('~')) {
    return path.join(os.homedir(), filePath.slice(1).replace(/^\//, ''));
  }
  return filePath;
}

function resolveHelperScript(scriptName: string): string | null {
  const candidates = [
    path.join(process.resourcesPath || '', 'resources', 'helpers', scriptName),
    path.join(process.resourcesPath || '', 'resources', scriptName),
    path.join(process.resourcesPath || '', scriptName),
    path.resolve(__dirname, '..', '..', 'resources', 'helpers', scriptName),
    path.resolve(__dirname, '..', '..', 'resources', scriptName),
    path.join(app.getAppPath(), 'resources', 'helpers', scriptName),
    path.join(app.getAppPath(), 'resources', scriptName),
  ];
  return candidates.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
}

function shellOutHelper(pythonPath: string, scriptName: string, payload: any): Promise<any> {
  return new Promise((resolve) => {
    const scriptPath = resolveHelperScript(scriptName);
    if (!scriptPath) {
      resolve({ success: false, error: `${scriptName} not found in resources` });
      return;
    }
    const proc = spawn(pythonPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', (err) => resolve({ success: false, error: `Failed to spawn ${pythonPath}: ${err.message}` }));
    proc.on('close', (code) => {
      if (code !== 0 && !stdout) {
        resolve({ success: false, error: stderr || `${scriptName} exited with code ${code}` });
        return;
      }
      try {
        const last = stdout.trim().split('\n').pop() || '';
        resolve(JSON.parse(last));
      } catch (err) {
        resolve({ success: false, error: `Could not parse helper output: ${(err as Error).message}. stderr: ${stderr}` });
      }
    });
    try {
      proc.stdin.write(JSON.stringify(payload));
      proc.stdin.end();
    } catch (err) {
      resolve({ success: false, error: `Failed to write to helper stdin: ${(err as Error).message}` });
    }
  });
}

function getPythonPath(): string | null {
  const candidates = [
    path.join(VIXYNT_HOME, 'venv', 'bin', 'python3'),
    path.join(VIXYNT_HOME, 'venv', 'Scripts', 'python.exe'),
    path.join(os.homedir(), '.venv', 'bin', 'python3'),
    path.join(os.homedir(), '.venv', 'Scripts', 'python.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const which = require('child_process').execSync('which python3 || which python', { encoding: 'utf8' }).trim();
    if (which) return which;
  } catch {}
  return null;
}

// File-system IPC
ipcMain.handle('readDirectory', async (_, dirPath: string) => {
  try {
    const resolved = expandHomeDir(dirPath);
    const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
    return entries.map(e => ({
      name: e.name, path: path.join(resolved, e.name), isDirectory: e.isDirectory(),
      size: e.isFile() ? fs.statSync(path.join(resolved, e.name)).size : 0,
      modified: e.isFile() ? fs.statSync(path.join(resolved, e.name)).mtime.toISOString() : '',
    }));
  } catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('readDirectoryImages', async (_, dirPath: string) => {
  try {
    const resolved = expandHomeDir(dirPath);
    const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
    const images = entries.filter(e => {
      const ext = e.name.split('.').pop()?.toLowerCase() || '';
      return e.isFile() && ['png','jpg','jpeg','gif','webp','svg','bmp','ico'].includes(ext);
    }).map(e => {
      const full = path.join(resolved, e.name);
      return {
        name: e.name,
        path: full,
        url: `media://${full}`,
        size: fs.statSync(full).size,
        modified: fs.statSync(full).mtime.toISOString(),
      };
    });
    return images;
  } catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('ensureDirectory', async (_, dirPath: string) => {
  try { await fs.promises.mkdir(expandHomeDir(dirPath), { recursive: true }); return { success: true }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('getHomeDir', async () => os.homedir());
ipcMain.handle('show-open-dialog', async (_, options) => {
  const win = BrowserWindow.getFocusedWindow(); if (!win) return { canceled: true };
  return dialog.showOpenDialog(win, options);
});
ipcMain.handle('show-save-dialog', async (_, options) => {
  const win = BrowserWindow.getFocusedWindow(); if (!win) return { canceled: true };
  return dialog.showSaveDialog(win, options);
});
ipcMain.handle('read-file-content', async (_, filePath: string) => {
  try { const content = await fs.promises.readFile(expandHomeDir(filePath), 'utf-8'); return { content }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('write-file-content', async (_, filePath: string, content: string) => {
  try { await fs.promises.writeFile(expandHomeDir(filePath), content, 'utf-8'); return { success: true }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('read-file-buffer', async (_, filePath: string) => {
  try { const data = await fs.promises.readFile(expandHomeDir(filePath)); return { data: Array.from(data) }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('write-file-buffer', async (_, filePath: string, uint8: number[]) => {
  try { await fs.promises.writeFile(expandHomeDir(filePath), Buffer.from(uint8)); return { success: true }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('getFileStats', async (_, filePath: string) => {
  try { const s = fs.statSync(expandHomeDir(filePath)); return { size: s.size, modified: s.mtime.toISOString(), isDirectory: s.isDirectory() }; }
  catch (e) { return { error: (e as Error).message }; }
});
ipcMain.handle('file-exists', async (_, filePath: string) => { try { return fs.existsSync(expandHomeDir(filePath)); } catch { return false; } });
ipcMain.handle('delete-file', async (_, filePath: string) => { try { fs.unlinkSync(expandHomeDir(filePath)); return { success: true }; } catch (e) { return { error: (e as Error).message }; } });
ipcMain.handle('copy-file', async (_, src: string, dest: string) => { try { fs.copyFileSync(expandHomeDir(src), expandHomeDir(dest)); return { success: true }; } catch (e) { return { error: (e as Error).message }; } });
ipcMain.handle('renameFile', async (_, oldPath: string, newPath: string) => { try { fs.renameSync(expandHomeDir(oldPath), expandHomeDir(newPath)); return { success: true }; } catch (e) { return { error: (e as Error).message }; } });
ipcMain.handle('open-in-native-explorer', async (_, filePath: string) => {
  const { shell } = require('electron');
  shell.showItemInFolder(expandHomeDir(filePath)); return { success: true };
});

ipcMain.handle('getAvailableImageModels', async (_, currentPath) => {
  if (!currentPath) return { models: [], error: 'Current path is required to fetch image models.', backend: backendState };
  // The renderer loads models immediately after creating its window. Wait for
  // Python/Flask to finish importing rather than reporting ECONNREFUSED while
  // the backend is starting normally.
  const started = await startBackend();
  if (started.status !== 'ready') {
    return { models: [], error: started.error || 'Backend failed to start.', backend: started };
  }
  const url = `${BACKEND_URL}/api/image_models?currentPath=${encodeURIComponent(currentPath)}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      const errorText = await response.text();
      const msg = `Backend returned HTTP ${response.status}: ${errorText.slice(0, 300)}`;
      logBackend(`image_models failed: ${msg}`);
      return { models: [], error: msg, backend: backendState };
    }
    const data = await response.json();
    if (!Array.isArray(data.models)) data.models = [];
    logBackend(`image_models ok: ${data.models.length} model(s)`);
    backendState.status = 'ready';
    backendState.lastChecked = Date.now();
    return { ...data, backend: backendState };
  } catch (err: any) {
    // Distinguish "backend down" from "backend returned junk" so the UI can
    // say something actionable rather than a bare "fetch failed".
    const cause = err?.cause?.code || err?.code || err?.name || 'unknown';
    const msg = cause === 'ECONNREFUSED' || err?.name === 'TimeoutError'
      ? `Backend is not running on ${BACKEND_URL} (${cause}). Click "Start backend".`
      : `Failed to fetch image models from backend: ${err?.message || cause}`;
    logBackend(`image_models failed: ${msg}`);
    backendState.status = 'failed';
    backendState.error = msg;
    return { models: [], error: msg, backend: backendState };
  }
});

// Backend lifecycle IPC
ipcMain.handle('backend-status', async () => {
  const probe = await probeBackend();
  if (probe.ok) {
    backendState.status = 'ready';
    backendState.error = null;
  } else if (backendState.status === 'ready') {
    backendState.status = 'failed';
    backendState.error = probe.detail;
  }
  backendState.lastChecked = Date.now();
  return { ...backendState, log: backendLog.slice(-40) };
});

ipcMain.handle('backend-start', async () => startBackend());
ipcMain.handle('backend-stop', async () => { stopBackend(); return { ...backendState }; });
ipcMain.handle('backend-log', async () => backendLog.slice(-80));

// Image generation IPC — proxy to the shared backend exactly like incognide does
ipcMain.handle('generate_images', async (_, { prompt, n, model, provider, attachments, baseFilename, currentPath, workspacePath, width, height, customModelPath }) => {
  console.log(`[Main Process] Image gen request: n=${n} prompt="${prompt}" model="${model}" provider=${provider}`);

  if (!prompt) return { error: 'Prompt cannot be empty' };
  if (!model || !provider) return { error: 'Image model and provider must be selected.' };

  const needsLocalVenv = provider === 'diffusers' || !!customModelPath;

  if (!needsLocalVenv) {
    logBackend(`generate_images -> provider=${provider} model=${model} n=${n}`);
    const started = Date.now();
    try {
      const response = await fetch(`${BACKEND_URL}/api/generate_images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, n, model, provider, attachments, baseFilename, currentPath, width, height }),
        signal: AbortSignal.timeout(300_000),
      });
      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      if (!response.ok) {
        const raw = await response.text();
        let detail = raw.slice(0, 400);
        try {
          const parsed = JSON.parse(raw);
          detail = parsed.error || parsed.message || detail;
        } catch {}
        logBackend(`generate_images failed HTTP ${response.status} after ${elapsed}s: ${detail}`);
        return { error: `Backend HTTP ${response.status}: ${detail}` };
      }
      const data: any = await response.json();
      if (data.error) {
        logBackend(`generate_images returned error after ${elapsed}s: ${data.error}`);
        return { error: data.error };
      }
      logBackend(`generate_images ok in ${elapsed}s: ${(data.filenames || []).length} file(s)`);
      return { images: data.images, filenames: data.filenames, generation_id: data.generation_id };
    } catch (error: any) {
      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      const cause = error?.cause?.code || error?.code || error?.name || 'unknown';
      let msg: string;
      if (cause === 'ECONNREFUSED') {
        msg = `Backend is not running on ${BACKEND_URL}. Start it from the status bar or run: npcpy.serve --port ${BACKEND_PORT}`;
      } else if (error?.name === 'TimeoutError') {
        msg = `Generation timed out after ${elapsed}s (model=${model}). The backend is up but did not finish.`;
      } else {
        msg = `Generation failed after ${elapsed}s: ${error?.message || cause}`;
      }
      logBackend(`generate_images FAILED: ${msg}`);
      return { error: msg };
    }
  }

  // Local diffusers path: shell out to Python helper
  const outputDir = currentPath && currentPath.startsWith('~')
    ? path.join(os.homedir(), currentPath.slice(1).replace(/^\//, ''))
    : (currentPath || path.join(VIXYNT_HOME, 'images'));

  const python = getPythonPath();
  if (!python) {
    return { error: 'No Python environment found. Install npcpy with diffusers+torch in a venv and try again.' };
  }

  const payload = {
    prompt,
    n,
    model,
    provider,
    attachments,
    base_filename: baseFilename || 'vixynt_gen_',
    output_dir: outputDir,
    width,
    height,
    custom_model_path: customModelPath,
  };

  const result = await shellOutHelper(python, 'run_image_gen.py', payload);
  if (!result.success) {
    console.error('Image generation (shell-out) failed:', result.error);
    return { error: result.error };
  }

  const paths = result.paths || [];
  const filenames = paths.map((p: string) => path.basename(p));
  return { images: paths.map((p: string) => `file://${p}`), filenames, generation_id: `gen_${Date.now()}` };
});

ipcMain.handle('save-generated-image', async (_, blob: any, folderPath: string, filename: string) => {
  try {
    const data = Buffer.from(blob, 'base64');
    const dir = expandHomeDir(folderPath);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, filename), data);
    return { success: true, path: path.join(dir, filename) };
  } catch (e) { return { error: (e as Error).message }; }
});

ipcMain.handle('generative-fill', async (_, params) => {
  try {
    const response = await fetch(`${BACKEND_URL}/api/generative_fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Generative fill failed');
    }
    return await response.json();
  } catch (error: any) {
    console.error('Generative fill error:', error);
    return { error: error.message };
  }
});

// Fine-tuning IPC
const finetuneJobsDir = path.join(VIXYNT_HOME, 'finetune_jobs');

ipcMain.handle('finetune-diffusers', async (_, params) => {
  try {
    const workspacePath = params.workspacePath || params.currentPath;
    const python = getPythonPath();
    if (!python) {
      return { error: 'No Python environment found. Install npcpy with diffusers+torch in a venv and try again.' };
    }
    const scriptPath = resolveHelperScript('run_finetune_diffusers.py');
    if (!scriptPath) return { error: 'run_finetune_diffusers.py not found in resources' };

    const jobId = `ft_${Date.now()}`;
    const jobDir = path.join(finetuneJobsDir, jobId);
    await fs.promises.mkdir(jobDir, { recursive: true });
    const statusFile = path.join(jobDir, 'status.json');

    const payload = {
      images: params.images,
      captions: params.captions,
      output_name: params.outputName,
      output_path: params.outputPath,
      epochs: params.epochs,
      batch_size: params.batchSize,
      learning_rate: params.learningRate,
      job_id: jobId,
      status_file: statusFile,
    };

    const proc = spawn(python, [scriptPath], {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
    });
    try {
      proc.stdin.write(JSON.stringify(payload));
      proc.stdin.end();
    } catch (err: any) {
      return { error: `Failed to start helper: ${err.message}` };
    }
    proc.unref();

    await fs.promises.writeFile(statusFile, JSON.stringify({ status: 'running', job_id: jobId, start_time: new Date().toISOString() }));
    return { job_id: jobId, status_file: statusFile };
  } catch (error: any) {
    console.error('Finetune diffusers error:', error);
    return { error: error.message };
  }
});

ipcMain.handle('get-finetune-status', async (_, jobId: string) => {
  const statusFile = path.join(finetuneJobsDir, jobId, 'status.json');
  try {
    const raw = await fs.promises.readFile(statusFile, 'utf8');
    return JSON.parse(raw);
  } catch (err: any) {
    return { error: `Status not available for job ${jobId}: ${err.message}` };
  }
});

// ─── Update checker ───
const fsPromises = fs.promises;
const APP_VERSION = (() => {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    return (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version as string) || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const UPDATE_MANIFEST_URL = 'https://storage.googleapis.com/vixynt-executables/manifest.json';

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

function platformDownloadKey(): string {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32') return 'windows-x64';
  if (platform === 'linux') return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
  return 'macos-arm64';
}

ipcMain.handle('get-app-version', () => APP_VERSION);

ipcMain.handle('check-for-updates', async () => {
  try {
    const response = await fetch(UPDATE_MANIFEST_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest: any = await response.json();
    const latestVersion: string = manifest.version || '0.0.0';
    const hasUpdate = compareVersions(latestVersion, APP_VERSION) > 0;
    const platformKey = platformDownloadKey();
    const releaseUrl: string = manifest.downloads?.[platformKey] || UPDATE_MANIFEST_URL;
    return {
      success: true,
      currentVersion: APP_VERSION,
      latestVersion,
      hasUpdate,
      releaseUrl,
      downloads: manifest.downloads || {},
    };
  } catch (err: any) {
    return { success: false, error: err?.message || String(err), currentVersion: APP_VERSION };
  }
});

ipcMain.handle('open-external', async (_event, url: string) => {
  try {
    await shell.openExternal(url);
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message };
  }
});

ipcMain.handle('download-and-install-update', async (event, { releaseUrl }: { releaseUrl: string }) => {
  try {
    const tmpDir = path.join(os.tmpdir(), 'vixynt-update');
    await fsPromises.mkdir(tmpDir, { recursive: true });
    const fileName = path.basename(new URL(releaseUrl).pathname) || 'vixynt-update';
    const filePath = path.join(tmpDir, fileName);

    const response = await fetch(releaseUrl);
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);
    if (!response.body) throw new Error('No response body');

    const totalBytes = parseInt(response.headers.get('content-length') || '0', 10);
    let receivedBytes = 0;
    const fileStream = fs.createWriteStream(filePath);
    const nodeStream = Readable.fromWeb(response.body as any);

    await new Promise<void>((resolve, reject) => {
      nodeStream.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (totalBytes > 0) {
          const progress = Math.round((receivedBytes / totalBytes) * 100);
          event.sender.send('update-download-progress', { progress, receivedBytes, totalBytes });
        }
      });
      nodeStream.pipe(fileStream);
      nodeStream.on('error', reject);
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });

    const platform = process.platform;
    if (platform === 'darwin' && filePath.endsWith('.dmg')) {
      spawn('open', [filePath], { detached: true, stdio: 'ignore' }).unref();
    } else if (platform === 'win32') {
      spawn(filePath, [], { detached: true, stdio: 'ignore' }).unref();
    } else if (platform === 'linux') {
      if (filePath.endsWith('.AppImage')) {
        await fsPromises.chmod(filePath, 0o755);
        spawn(filePath, [], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [filePath], { detached: true, stdio: 'ignore' }).unref();
      }
    }

    return { success: true, filePath };
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) };
  }
});
