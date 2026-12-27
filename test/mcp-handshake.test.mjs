import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_ROOT, 'dist', 'server.mjs');
const UI_HTML_PATH = path.join(REPO_ROOT, 'dist', 'ui', 'app.html');

test('MCP stdio server responds to initialize, tools/list (with MCP App metadata), resources/read, and open_dashboard', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-mcp-'));
  const child = spawn(
    process.execPath,
    [SERVER_PATH, '--data-dir', dataDir, '--ui-html', UI_HTML_PATH],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
      nl = buf.indexOf('\n');
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.ok(init.result?.capabilities?.tools);
    assert.ok(init.result?.capabilities?.resources);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsResp = await rpc(2, 'tools/list');
    const tools = toolsResp.result.tools;
    const openDash = tools.find((t) => t.name === 'open_dashboard');
    assert.ok(openDash, 'open_dashboard tool must be registered');
    assert.equal(openDash._meta?.ui?.resourceUri, 'ui://agy-codex/dashboard.html');
    assert.equal(openDash._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

    for (const appToolName of ['app_get_snapshot', 'app_get_round_detail', 'app_cancel_codex', 'app_human_action', 'app_open_workspace']) {
      const tool = tools.find((t) => t.name === appToolName);
      assert.deepEqual(tool?._meta?.ui?.visibility, ['app'], `${appToolName} must be app-only`);
    }

    assert.ok(tools.some((t) => t.name === 'set_codex_model'), 'set_codex_model must be model-visible');
    assert.ok(!tools.some((t) => t.name === 'app_fetch_models'), 'legacy app_fetch_models should stay removed');
    assert.ok(!tools.some((t) => t.name === 'app_save_profile'), 'legacy app_save_profile should stay removed');

    const resResp = await rpc(3, 'resources/read', { uri: 'ui://agy-codex/dashboard.html' });
    const content = resResp.result.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.includes('<!DOCTYPE html>') || content.text.includes('<!doctype html>'));
    assert.ok(content.text.length < 10 * 1024 * 1024);

    // Entrypoint launches call open_dashboard with {}
    const openResp = await rpc(4, 'tools/call', { name: 'open_dashboard', arguments: {} });
    assert.equal(openResp.result.isError, undefined);
    assert.ok(Array.isArray(openResp.result.structuredContent.missions));
  } finally {
    child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
