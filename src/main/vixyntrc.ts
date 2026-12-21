// src/main/vixyntrc.ts
//
// ~/.vixyntrc is Vixynt's own config file. Vixynt has no dependency on npcsh
// at all: it reads only this file. The format matches the npcsh convention
// (KEY=VALUE lines, optional `export` prefix, # comments, quoted values) so
// users of both tools feel at home, but nothing is sourced from anywhere else.
//
// Recognized keys:
//   BACKEND_PYTHON_PATH  interpreter used to run `python -m npcpy.serve`
//   VIXYNT_MODEL         default model for CLI/GUI generation      (optional)
//   VIXYNT_PROVIDER      default provider for CLI/GUI generation   (optional)
//   VIXYNT_OUTPUT_DIR    default directory for generated images    (optional)

import fs from 'fs';
import os from 'os';
import path from 'path';

export interface VixyntConfig {
  backendPythonPath: string | null;
  defaultModel: string | null;
  defaultProvider: string | null;
  defaultOutputDir: string | null;
}

const RC_PATH = path.join(os.homedir(), '.vixyntrc');

// Vixynt keeps its application state in ~/.vixynt. Nothing about Vixynt
// imports, sources, or migrates from ~/.npcshrc or any npcsh path.
export const VIXYNT_HOME = path.join(os.homedir(), '.vixynt');

function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, '$2');
}

function expandHome(value: string): string {
  return value.replace(/^~(?=\/|$)/, os.homedir());
}

function parseKey(content: string, key: string): string | null {
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}=(.*?)\\s*$`, 'm');
  const m = content.match(re);
  return m ? unquote(m[1]) : null;
}

function seedIfNeeded(): void {
  // Seed a commented template so `cat ~/.vixyntrc` teaches the format. If the
  // file already exists we leave it alone — user config is never clobbered.
  if (fs.existsSync(RC_PATH)) return;
  const lines = [
    '# Vixynt configuration',
    '#',
    '# BACKEND_PYTHON_PATH=/path/to/python   # interpreter with npcpy installed',
    '# VIXYNT_MODEL=gemini-3.1-flash-image   # default generation model',
    '# VIXYNT_PROVIDER=gemini                # default provider',
    '# VIXYNT_OUTPUT_DIR=~/vixynt_images     # CLI output when -o is not given',
    '',
  ];
  try {
    fs.writeFileSync(RC_PATH, lines.join('\n'), 'utf8');
  } catch {
    // A read-only home dir must not kill the app; fall back to defaults.
  }
}

export function loadVixyntConfig(): VixyntConfig {
  seedIfNeeded();
  let content = '';
  try {
    content = fs.readFileSync(RC_PATH, 'utf8');
  } catch {
    content = '';
  }
  const cfg: VixyntConfig = {
    backendPythonPath: null,
    defaultModel: null,
    defaultProvider: null,
    defaultOutputDir: null,
  };
  const python = parseKey(content, 'BACKEND_PYTHON_PATH');
  if (python) {
    const expanded = expandHome(python);
    if (fs.existsSync(expanded)) cfg.backendPythonPath = expanded;
  }
  cfg.defaultModel = parseKey(content, 'VIXYNT_MODEL');
  cfg.defaultProvider = parseKey(content, 'VIXYNT_PROVIDER');
  const outDir = parseKey(content, 'VIXYNT_OUTPUT_DIR');
  if (outDir) cfg.defaultOutputDir = expandHome(outDir);
  return cfg;
}

export function vixyntRcPath(): string {
  return RC_PATH;
}
