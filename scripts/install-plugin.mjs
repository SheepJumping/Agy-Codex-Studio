import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const pluginSrcDir = path.join(repoRoot, 'plugin');
const distDir = path.join(repoRoot, 'dist');
const serverBundle = path.join(distDir, 'server.mjs');
const uiBundle = path.join(distDir, 'ui', 'app.html');

const targetDir =
  process.argv[2] ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-codex');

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

if (!fs.existsSync(serverBundle)) {
  console.error(`Missing server bundle at ${serverBundle}. Run "npm run build" first.`);
  process.exit(1);
}
if (!fs.existsSync(uiBundle)) {
  console.error(`Missing UI bundle at ${uiBundle}. Run "npm run build" first.`);
  process.exit(1);
}

// Validate JSON manifests before copying
const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginSrcDir, 'plugin.json'), 'utf8'));
const mcpConfigJson = JSON.parse(fs.readFileSync(path.join(pluginSrcDir, 'mcp_config.json'), 'utf8'));

if (!pluginJson.name) {
  throw new Error('plugin.json is missing required "name" field.');
}
if (!mcpConfigJson.mcpServers?.orchestrator) {
  throw new Error('mcp_config.json is missing "mcpServers.orchestrator".');
}

fs.mkdirSync(targetDir, { recursive: true });
copyRecursive(pluginSrcDir, targetDir);

const targetDistDir = path.join(targetDir, 'dist');
const targetUiDir = path.join(targetDistDir, 'ui');
fs.mkdirSync(targetUiDir, { recursive: true });
fs.copyFileSync(serverBundle, path.join(targetDistDir, 'server.mjs'));
fs.copyFileSync(uiBundle, path.join(targetUiDir, 'app.html'));

const uiSizeKb = (fs.statSync(path.join(targetUiDir, 'app.html')).size / 1024).toFixed(1);
const srvSizeKb = (fs.statSync(path.join(targetDistDir, 'server.mjs')).size / 1024).toFixed(1);

console.log(`Installed plugin "${pluginJson.name}" to: ${targetDir}`);
console.log(`  - server.mjs: ${srvSizeKb} KB`);
console.log(`  - ui/app.html: ${uiSizeKb} KB`);
