import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, TOOLS } from '../src/index.js';

const env = { APPS_SCRIPT_URL: 'https://script.google.com/macros/s/X/exec', DUET_API_KEY: 'k3y', MCP_PATH_TOKEN: 'tok' };
const base = 'https://mcp.example.workers.dev/mcp/tok';

function post(body, url = base) {
  return new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function fakeBackend(reply) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), { status: 200 });
  };
  return { calls, impl };
}

test('rejects wrong path token', async () => {
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'https://x/mcp/nope'), env);
  assert.equal(res.status, 404);
});

test('rejects when no token configured', async () => {
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 1, method: 'ping' }), { ...env, MCP_PATH_TOKEN: '' });
  assert.equal(res.status, 404);
});

test('initialize negotiates protocol version', async () => {
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }), env);
  const body = await res.json();
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.ok(body.result.capabilities.tools);
  assert.equal(body.result.serverInfo.name, 'house-bot');

  const res2 = await handleRequest(post({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }), env);
  assert.equal((await res2.json()).result.protocolVersion, '2025-11-25');
});

test('notifications get 202 with no body', async () => {
  const res = await handleRequest(post({ jsonrpc: '2.0', method: 'notifications/initialized' }), env);
  assert.equal(res.status, 202);
});

test('GET is 405', async () => {
  const res = await handleRequest(new Request(base, { method: 'GET' }), env);
  assert.equal(res.status, 405);
});

test('tools/list hides internal action names', async () => {
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), env);
  const { result } = await res.json();
  assert.equal(result.tools.length, TOOLS.length);
  for (const t of result.tools) {
    assert.equal(t.action, undefined);
    assert.equal(t.inputSchema.type, 'object');
  }
  assert.deepEqual(result.tools.map((t) => t.name).sort(),
    ['add_tasks', 'archive_task', 'complete_task', 'get_household', 'get_task', 'list_tasks', 'set_recurrence', 'snooze_task', 'update_task']);
});

test('tools/call forwards action, args and key to Apps Script', async () => {
  const be = fakeBackend({ ok: true, result: [{ id: '7', title: 'Mow lawn' }] });
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_tasks', arguments: { owner: 'Todd' } } }), env, be.impl);
  const { result } = await res.json();
  assert.equal(be.calls.length, 1);
  assert.equal(be.calls[0].url, env.APPS_SCRIPT_URL + '?api=1');
  assert.deepEqual(be.calls[0].body, { owner: 'Todd', action: 'list_tasks', key: 'k3y' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { tasks: [{ id: '7', title: 'Mow lawn' }] });
  assert.match(result.content[0].text, /Mow lawn/);
});

test('caller cannot override the API key', async () => {
  const be = fakeBackend({ ok: true, result: {} });
  await handleRequest(post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'complete_task', arguments: { task_id: '3', key: 'evil', action: 'archive_task' } } }), env, be.impl);
  assert.equal(be.calls[0].body.key, 'k3y');
  assert.equal(be.calls[0].body.action, 'complete_task');
});

test('backend error becomes isError tool result', async () => {
  const be = fakeBackend({ ok: false, error: 'unknown task_id 99' });
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_task', arguments: { task_id: '99' } } }), env, be.impl);
  const { result } = await res.json();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unknown task_id 99/);
});

test('non-JSON backend response is surfaced', async () => {
  const be = fakeBackend('<html>quota</html>');
  const res = await handleRequest(post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_household', arguments: {} } }), env, be.impl);
  const { result } = await res.json();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /non-JSON.*quota/);
});

test('unknown tool and method are JSON-RPC errors', async () => {
  const r1 = await (await handleRequest(post({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'nope' } }), env)).json();
  assert.equal(r1.error.code, -32602);
  const r2 = await (await handleRequest(post({ jsonrpc: '2.0', id: 9, method: 'resources/list' }), env)).json();
  assert.equal(r2.error.code, -32601);
});

test('batch requests', async () => {
  const res = await handleRequest(post([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' }
  ]), env);
  const body = await res.json();
  assert.equal(body.length, 1);
  assert.deepEqual(body[0], { jsonrpc: '2.0', id: 1, result: {} });
});

test('malformed JSON is a parse error', async () => {
  const res = await handleRequest(new Request(base, { method: 'POST', body: '{nope' }), env);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32700);
});
