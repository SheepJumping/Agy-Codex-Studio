import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const pluginSrcDir = path.join(repoRoot, 'plugin');
const serverBundle = path.join(repoRoot, 'dist', 'server.mjs');
const uiBundle = path.join(repoRoot, 'dist', 'ui', 'app.html');
const releaseRoot = path.join(repoRoot, 'release');

if (!fs.existsSync(serverBundle) || !fs.existsSync(uiBundle)) {
  console.error('Missing dist bundles. Run "npm run build" before packing a release.');
  process.exit(1);
}

const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginSrcDir, 'plugin.json'), 'utf8'));
const mcpConfigJson = JSON.parse(fs.readFileSync(path.join(pluginSrcDir, 'mcp_config.json'), 'utf8'));
const pluginId = pluginJson.name || 'agy-codex';
const version = pluginJson.version || '0.1.0';

const stageDir = path.join(releaseRoot, pluginId);
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

function copyRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

copyRecursive(pluginSrcDir, stageDir);
fs.mkdirSync(path.join(stageDir, 'dist', 'ui'), { recursive: true });
fs.copyFileSync(serverBundle, path.join(stageDir, 'dist', 'server.mjs'));
fs.copyFileSync(uiBundle, path.join(stageDir, 'dist', 'ui', 'app.html'));

// --- Privacy & Portability Audit Gate ---
const currentUser = os.userInfo().username;
const homeDir = os.homedir();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const leakRules = [
  {
    name: 'Local repo root path',
    regex: new RegExp(escapeRegex(repoRoot), 'i'),
  },
  {
    name: 'Local repo root path (forward slash)',
    regex: new RegExp(escapeRegex(repoRoot.replace(/\\/g, '/')), 'i'),
  },
  {
    name: 'Local home directory path',
    regex: new RegExp(escapeRegex(homeDir), 'i'),
  },
  {
    name: 'Local home directory path (forward slash)',
    regex: new RegExp(escapeRegex(homeDir.replace(/\\/g, '/')), 'i'),
  },
  {
    name: 'Hardcoded Windows user path',
    regex: /[A-Za-z]:\\Users\\[^%\s"'`<]+/i,
  },
  {
    name: 'Hardcoded macOS/Linux user path',
    regex: /\/(?:Users|home)\/[a-zA-Z0-9._-]+/,
  },
  {
    name: 'Local file:/// URL',
    regex: /file:\/\/\/[A-Za-z]:/i,
  },
  {
    name: 'Potential OpenAI API key',
    regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  },
];

// Only check bare username if it's non-generic (>= 4 chars) on non-minified text files
const strictTextFilesOnly = new Set(['.md', '.json', '.svg', '.txt']);

function listAllFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else out.push(full);
  }
  return out;
}

const findings = [];
for (const file of listAllFiles(stageDir)) {
  const rel = path.relative(stageDir, file);
  const ext = path.extname(file).toLowerCase();
  const content = fs.readFileSync(file, 'utf8');

  for (const rule of leakRules) {
    const match = content.match(rule.regex);
    if (match) {
      findings.push({ file: rel, rule: rule.name, snippet: match[0] });
    }
  }

  if (strictTextFilesOnly.has(ext) && currentUser && currentUser.length >= 4) {
    const userRegex = new RegExp(`\\b${escapeRegex(currentUser)}\\b`, 'i');
    const match = content.match(userRegex);
    if (match) {
      findings.push({ file: rel, rule: 'Current OS username in plugin text file', snippet: match[0] });
    }
  }
}

// Verify mcp_config.json uses portable placeholders only
const mcpText = JSON.stringify(mcpConfigJson);
if (!mcpText.includes('${PLUGIN_ROOT}') || !mcpText.includes('${PLUGIN_DATA}')) {
  findings.push({
    file: 'mcp_config.json',
    rule: 'Missing portable ${PLUGIN_ROOT} / ${PLUGIN_DATA} placeholders',
    snippet: mcpText,
  });
}

if (findings.length > 0) {
  console.error('\n[FAIL] Release privacy/portability audit blocked packaging:');
  for (const f of findings) {
    console.error(`  - ${f.file}: ${f.rule} -> "${f.snippet}"`);
  }
  fs.rmSync(stageDir, { recursive: true, force: true });
  process.exit(1);
}

// Remove stale release archives before creating the current ZIP archive
for (const entry of fs.readdirSync(releaseRoot, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.startsWith(`${pluginId}-v`) && entry.name.endsWith('.zip')) {
    fs.rmSync(path.join(releaseRoot, entry.name), { force: true });
  }
}
const zipPath = path.join(releaseRoot, `${pluginId}-v${version}.zip`);

let zipCreated = false;
try {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir}' -DestinationPath '${zipPath}' -Force`,
      ],
      { stdio: 'pipe', windowsHide: true },
    );
    zipCreated = fs.existsSync(zipPath);
  } else {
    execFileSync('zip', ['-r', zipPath, pluginId], { cwd: releaseRoot, stdio: 'pipe' });
    zipCreated = fs.existsSync(zipPath);
  }
} catch (err) {
  console.warn(`Warning: could not create zip archive automatically: ${err instanceof Error ? err.message : String(err)}`);
}

console.log(`[PASS] Privacy & portability audit passed (0 personal paths or secrets detected).`);
console.log(`Release folder ready: ${stageDir}`);
if (zipCreated) {
  const zipKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
  console.log(`Release archive ready: ${zipPath} (${zipKb} KB)`);
}
