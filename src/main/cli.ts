// src/main/cli.ts
//
// Headless CLI mode. When the Vixynt binary is invoked with a recognized
// subcommand or generation flags, no window is created. The CLI starts (or
// adopts) the same npcpy backend the GUI uses, requests generation, writes
// the resulting images to disk and exits.
//
// Examples:
//   vixynt generate --prompt "a red fox" --model dall-e-3 --provider openai -n 3 --output ~/foxes
//   vixynt gen -p "a red fox" -m dall-e-3 --provider openai -n 1 -o out.png --ref ref1.png ref2.png
//   vixynt models                 # list available image models as JSON
//   vixynt --help
//
// Defaults come from ~/.vixyntrc (VIXYNT_MODEL / VIXYNT_PROVIDER /
// VIXYNT_OUTPUT_DIR) so a bare `vixynt gen -p "..."` works once configured.
//
// Exit codes: 0 success, 1 generation/argument error, 2 backend failure.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadVixyntConfig } from './vixyntrc.js';

export interface CliOptions {
  prompt: string | null;
  model: string | null;
  provider: string | null;
  n: number;
  output: string | null;
  refs: string[];
  width: number | null;
  height: number | null;
  baseFilename: string;
  currentPath: string;
  modelsOnly: boolean;
}

const CLI_FLAG_RE = /^(generate|gen|models|--help|-h|--version|-v)$/;

export function isCliInvocation(argv: string[]): boolean {
  // In packaged form argv[0] is the binary; in dev it is `electron .`. Either
  // way, the *first non-dev, non-package entry* decides CLI vs GUI.
  const args = cliArgv(argv);
  return args.length > 0 && CLI_FLAG_RE.test(args[0]);
}

export function cliArgv(argv: string[]): string[] {
  // electron dev: [electron-binary, '.', ...rest] — drop the two if the
  // second is the app path/'.'; packaged: [binary, ...rest] — drop argv[0].
  const args = argv.slice(1);
  if (args.length > 0 && (args[0] === '.' || args[0] === appPathGuess())) {
    return stripElectronFlags(args.slice(1));
  }
  return stripElectronFlags(args);
}

function appPathGuess(): string | undefined {
  try {
    if (process.defaultApp && process.argv.length > 1) return process.argv[1];
  } catch {}
  return undefined;
}

function stripElectronFlags(args: string[]): string[] {
  // Flags that belong to Chromium/Electron, not us, may appear on the cmdline.
  return args.filter(a => !a.startsWith('--enable-features') && !a.startsWith('--disable-'));
}

export function printHelp(): void {
  const lines = [
    'vixynt - image generation studio (GUI), with a headless CLI',
    '',
    'Usage:',
    '  vixynt                          Launch the desktop app',
    '  vixynt generate [opts]          Generate images without a window',
    '  vixynt models                   List available image models (JSON)',
    '  vixynt --help                   Show this help',
    '',
    'generate options:',
    '  -p, --prompt <text>             Prompt (required)',
    '  -m, --model <name>              Model (default: ~/.vixyntrc VIXYNT_MODEL)',
    '      --provider <name>           Provider (default: ~/.vixyntrc VIXYNT_PROVIDER)',
    '  -n, --number <n>                Number of images (default: 1)',
    '  -o, --output <dir|file>         Output dir or file (default: ~/.vixyntrc',
    '                                  VIXYNT_OUTPUT_DIR, else ~/.vixynt/images)',
    '      --ref <path...>             Reference image path(s) (repeatable)',
    '      --width <px>  --height <px> Size hint (model permitting)',
    '      --base-filename <prefix>    Filename prefix (default: vixynt_gen_)',
    '',
    'Note: the GUI flags --dev / --enable-features etc. are ignored here.',
  ];
  for (const l of lines) console.log(l);
}

export function parseCliArgs(argv: string[]): CliOptions {
  // Called only once isCliInvocation() returned true.
  const args = cliArgv(argv);
  const cfg = loadVixyntConfig();
  const opts: CliOptions = {
    prompt: null,
    model: cfg.defaultModel,
    provider: cfg.defaultProvider,
    n: 1,
    output: null,
    refs: [],
    width: null,
    height: null,
    baseFilename: 'vixynt_gen_',
    currentPath: process.cwd(),
    modelsOnly: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'models') { opts.modelsOnly = true; continue; }
    if (a === 'generate' || a === 'gen') continue;
    if (a === '-p' || a === '--prompt') { opts.prompt = args[++i]; continue; }
    if (a === '-m' || a === '--model') { opts.model = args[++i]; continue; }
    if (a === '--provider') { opts.provider = args[++i]; continue; }
    if (a === '-n' || a === '--number') { opts.n = Math.max(1, parseInt(args[++i], 10) || 1); continue; }
    if (a === '-o' || a === '--output') { opts.output = args[++i]; continue; }
    if (a === '--ref' || a === '--reference') {
      // Consume following non-flag args as reference paths.
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        opts.refs.push(args[++i]);
      }
      continue;
    }
    if (a.startsWith('--ref=')) { opts.refs.push(a.slice('--ref='.length)); continue; }
    if (a === '--width') { opts.width = parseInt(args[++i], 10) || null; continue; }
    if (a === '--height') { opts.height = parseInt(args[++i], 10) || null; continue; }
    if (a === '--base-filename') { opts.baseFilename = args[++i]; continue; }
    positional.push(a);
  }
  // Unflagged extras after --ref are already claimed; any leftover single
  // positional is treated as the prompt for convenience.
  if (!opts.prompt && positional.length > 0) opts.prompt = positional.join(' ');
  return opts;
}

function expandHome(value: string): string {
  return value.replace(/^~(?=\/|$)/, os.homedir());
}

function resolveOutputDir(output: string | null): string {
  if (output) {
    const expanded = expandHome(output);
    // If it has an image extension the user meant "this exact file".
    if (/\.(png|jpe?g|webp)$/i.test(expanded)) return path.dirname(expanded);
    return expanded;
  }
  const cfg = loadVixyntConfig();
  return cfg.defaultOutputDir || path.join(os.homedir(), '.vixynt', 'images');
}

function explicitOutputFile(output: string | null): string | null {
  if (!output) return null;
  const expanded = expandHome(output);
  return /\.(png|jpe?g|webp)$/i.test(expanded) ? expanded : null;
}

export interface BackendHandle {
  url: string;
  start: () => Promise<{ status: string; error: string | null }>;
  stop: () => void;
}

export async function runCli(
  argv: string[],
  backend: BackendHandle,
  log: (msg: string) => void,
): Promise<number> {
  const args = cliArgv(argv);
  if (args.includes('--help') || args.includes('-h')) { printHelp(); return 0; }
  if (args.includes('--version') || args.includes('-v')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
      console.log(pkg.version);
    } catch { console.log('unknown'); }
    return 0;
  }

  const opts = parseCliArgs(argv);

  log(`cli: starting backend for ${opts.modelsOnly ? 'model list' : 'generation'}`);
  const state = await backend.start();
  if (state.status !== 'ready') {
    console.error(`vixynt: backend failed to start: ${state.error || 'unknown error'}`);
    return 2;
  }

  if (opts.modelsOnly) {
    try {
      const res = await fetch(`${backend.url}/api/image_models?currentPath=${encodeURIComponent(opts.currentPath)}`, {
        signal: AbortSignal.timeout(20_000),
      });
      const data: any = await res.json();
      console.log(JSON.stringify(data.models || [], null, 2));
      return res.ok ? 0 : 1;
    } catch (e: any) {
      console.error(`vixynt: could not list models: ${e?.message || e}`);
      return 1;
    }
  }

  if (!opts.prompt) {
    console.error('vixynt: a prompt is required. Use --prompt "..." (see --help).');
    return 1;
  }
  if (!opts.model || !opts.provider) {
    console.error('vixynt: model and provider are required. Pass --model/--provider or set VIXYNT_MODEL/VIXYNT_PROVIDER in ~/.vixyntrc.');
    return 1;
  }

  // Reference images are sent as base64 attachments, matching the GUI path.
  const attachments: any[] = [];
  for (const ref of opts.refs) {
    const p = expandHome(ref);
    if (!fs.existsSync(p)) {
      console.error(`vixynt: reference image not found: ${p}`);
      return 1;
    }
    attachments.push({
      name: path.basename(p),
      data: fs.readFileSync(p).toString('base64'),
    });
  }

  const outputDir = resolveOutputDir(opts.output);
  fs.mkdirSync(outputDir, { recursive: true });

  const payload: any = {
    prompt: opts.prompt,
    n: opts.n,
    model: opts.model,
    provider: opts.provider,
    attachments,
    baseFilename: opts.baseFilename,
    currentPath: outputDir,
    width: opts.width ?? undefined,
    height: opts.height ?? undefined,
  };

  log(`cli: POST ${backend.url}/api/generate_images model=${opts.model} n=${opts.n}`);
  let data: any;
  try {
    const res = await fetch(`${backend.url}/api/generate_images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(600_000),
    });
    const raw = await res.text();
    try { data = JSON.parse(raw); } catch { data = { error: raw.slice(0, 400) }; }
    if (!res.ok) {
      console.error(`vixynt: backend HTTP ${res.status}: ${data.error || data.message || raw.slice(0, 200)}`);
      return 1;
    }
  } catch (e: any) {
    console.error(`vixynt: generation request failed: ${e?.message || e}`);
    return 1;
  }

  if (data.error) {
    console.error(`vixynt: ${data.error}`);
    return 1;
  }

  // The backend returns either saved filenames under currentPath or raw
  // base64 images; handle both so the CLI never depends on backend details.
  const saved: string[] = [];
  const forcedFile = explicitOutputFile(opts.output);
  if (Array.isArray(data.filenames) && data.filenames.length > 0) {
    for (const f of data.filenames) saved.push(path.isAbsolute(f) ? f : path.join(outputDir, f));
  } else if (Array.isArray(data.images) && data.images.length > 0) {
    for (let i = 0; i < data.images.length; i++) {
      let img: string = data.images[i];
      // Strip a data: URI prefix if present.
      const comma = img.indexOf(',');
      if (img.startsWith('data:image/') && comma !== -1) img = img.slice(comma + 1);
      if (img.startsWith('file://')) { saved.push(img.slice('file://'.length)); continue; }
      const target = forcedFile && i === 0
        ? forcedFile
        : path.join(outputDir, `${opts.baseFilename}${Date.now()}_${i}.png`);
      fs.writeFileSync(target, Buffer.from(img, 'base64'));
      saved.push(target);
    }
  } else {
    console.error('vixynt: backend returned no images.');
    return 1;
  }

  // If the user asked for one exact file and the backend chose its own name,
  // rename the first result.
  if (forcedFile && saved.length > 0 && saved[0] !== forcedFile) {
    fs.renameSync(saved[0], forcedFile);
    saved[0] = forcedFile;
  }

  for (const s of saved) console.log(s);
  return 0;
}
