/**
 * House Bot MCP server — a Cloudflare Worker that lets Claude Duet (and
 * any Claude app with this connector added) manage the household task
 * list. It speaks MCP's Streamable HTTP transport in stateless JSON
 * mode and forwards each tool call to the Apps Script backend's
 * ?api=1 endpoint (apps-script/DuetApi.gs), server-to-server, so the
 * Apps Script /exec 302 is followed by fetch() with no client involved.
 *
 * Telegram is untouched: both front ends write the same Sheet through
 * the same Apps Script functions.
 *
 * Endpoint: https://<worker>/mcp/<MCP_PATH_TOKEN>
 *
 * Secrets (wrangler secret put ...):
 *   APPS_SCRIPT_URL  the web app /exec URL
 *   DUET_API_KEY     must match the DUET_API_KEY script property
 *   MCP_PATH_TOKEN   long random string; the connector URL is the auth
 */

export const SERVER_INFO = { name: 'house-bot', title: 'House Bot', version: '1.0.0' };
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const PRIORITY = ['low', 'medium', 'high', 'critical'];
const EFFORT = ['10min', '30min', '1hour', '5hours', 'huge'];
const CONTEXT = ['home', 'vehicle', 'admin', 'errand', 'calls', 'outdoor'];
const HORIZON = ['near_term', 'long_term'];

const taskFieldProps = {
  title: { type: 'string' },
  detail: { type: 'string', description: 'Free-text notes.' },
  owner: { type: 'string', description: 'Who is responsible: a name or id from get_household. Empty string clears it.' },
  due: { type: 'string', description: 'YYYY-MM-DD.' },
  priority: { type: 'string', enum: PRIORITY },
  effort: { type: 'string', enum: EFFORT },
  context: { type: 'string', enum: CONTEXT },
  horizon: { type: 'string', enum: HORIZON, description: 'Only for undated "someday" tasks: near_term (next month or so) or long_term.' },
  parent_id: { type: 'string', description: 'Id of an existing top-level task this is a step of. One level of nesting only.' }
};

const taskId = { type: 'string', description: 'Task id from list_tasks.' };

export const TOOLS = [
  {
    name: 'get_household',
    title: 'Household info',
    description: 'Who is in the household (names and ids for task owners), who Duet acts as, today\'s date, and the allowed values for priority, effort, context and horizon. Call this first if you need to assign an owner or are unsure of the date.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    action: 'household'
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: 'List household tasks from House Bot (the same list as the Telegram bot). By default returns open tasks only, each with a bucket (Overdue, Due today, Tomorrow, This week, Next week, Later, or a backlog group).',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Only tasks owned by this person (name or id).' },
        query: { type: 'string', description: 'Case-insensitive text to match in title or notes.' },
        include_done: { type: 'boolean', description: 'Also include done and dropped tasks.' }
      }
    },
    annotations: { readOnlyHint: true },
    action: 'list_tasks'
  },
  {
    name: 'get_task',
    title: 'Get task',
    description: 'One task with its subtasks and recent activity history (who changed what, from Telegram or Duet).',
    inputSchema: { type: 'object', properties: { task_id: taskId }, required: ['task_id'] },
    annotations: { readOnlyHint: true },
    action: 'get_task'
  },
  {
    name: 'add_tasks',
    title: 'Add tasks',
    description: 'Create one or more household tasks. Each new task is also posted as a card in the family Telegram chat.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: Object.assign({}, taskFieldProps, {
              recurrence: { type: 'string', description: 'RRULE if recurring, e.g. FREQ=WEEKLY;BYDAY=TU.' }
            }),
            required: ['title']
          }
        }
      },
      required: ['tasks']
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    action: 'add_tasks'
  },
  {
    name: 'update_task',
    title: 'Update task',
    description: 'Change fields on a task (title, notes, owner, due date, priority, effort, context, waiting_on, horizon, parent). To finish a task use complete_task; to remove it use archive_task. If the other person set the priority, the response flags the disagreement.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: taskId,
        fields: {
          type: 'object',
          properties: Object.assign({}, taskFieldProps, {
            waiting_on: { type: 'string', description: 'Who or what this is blocked on.' }
          })
        }
      },
      required: ['task_id', 'fields']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    action: 'update_task'
  },
  {
    name: 'complete_task',
    title: 'Complete task',
    description: 'Mark a task done. A recurring task reopens with its next due date instead. If this was the last open subtask, the response says the parent is ready to complete (it is not completed automatically).',
    inputSchema: { type: 'object', properties: { task_id: taskId }, required: ['task_id'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    action: 'complete_task'
  },
  {
    name: 'snooze_task',
    title: 'Push task out',
    description: 'Push a task\'s due date out by a number of days from its current due date (or from today if undated).',
    inputSchema: {
      type: 'object',
      properties: { task_id: taskId, days: { type: 'integer', minimum: 1, maximum: 365 } },
      required: ['task_id', 'days']
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    action: 'snooze_task'
  },
  {
    name: 'set_recurrence',
    title: 'Set recurrence',
    description: 'Make a task recurring, or change how it recurs, with an RRULE such as FREQ=MONTHLY;INTERVAL=3.',
    inputSchema: {
      type: 'object',
      properties: { task_id: taskId, rrule: { type: 'string' } },
      required: ['task_id', 'rrule']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    action: 'set_recurrence'
  },
  {
    name: 'archive_task',
    title: 'Archive task',
    description: 'Remove a task from the active list without marking it done, for things no longer relevant. It can be restored from Telegram with /undo shortly after.',
    inputSchema: { type: 'object', properties: { task_id: taskId }, required: ['task_id'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
    action: 'archive_task'
  }
];

const TOOL_BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

function publicTool(t) {
  const { action, ...rest } = t;
  return rest;
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

/** Calls the Apps Script Duet API. Returns { ok, result?, error? }. */
export async function callBackend(env, action, args, fetchImpl = fetch) {
  const url = env.APPS_SCRIPT_URL + (env.APPS_SCRIPT_URL.includes('?') ? '&' : '?') + 'api=1';
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      body: JSON.stringify(Object.assign({}, args, { action, key: env.DUET_API_KEY })),
      redirect: 'follow'
    });
  } catch (err) {
    return { ok: false, error: 'Could not reach House Bot: ' + err };
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    return { ok: false, error: 'House Bot returned a non-JSON response (HTTP ' + res.status + '): ' + text.slice(0, 200) };
  }
}

async function callTool(env, params, fetchImpl) {
  const tool = TOOL_BY_NAME[params && params.name];
  if (!tool) return null;
  const args = (params && params.arguments) || {};
  const res = await callBackend(env, tool.action, args, fetchImpl);
  if (!res || !res.ok) {
    return { content: [{ type: 'text', text: 'Error: ' + ((res && res.error) || 'unknown error') }], isError: true };
  }
  const structured = Array.isArray(res.result) ? { tasks: res.result } : res.result;
  return {
    content: [{ type: 'text', text: JSON.stringify(res.result, null, 2) }],
    structuredContent: structured
  };
}

/** Handles one JSON-RPC message. Returns a response object, or null for notifications. */
export async function handleRpc(env, msg, fetchImpl) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id, -32600, 'Invalid Request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;

  switch (msg.method) {
    case 'initialize': {
      const requested = msg.params && msg.params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'House Bot is the household task list shared by the family, also used from Telegram. ' +
          'Use list_tasks to see what is open, add_tasks to capture new tasks, and complete_task, snooze_task or update_task to manage them. ' +
          'Dates are YYYY-MM-DD in America/Los_Angeles; call get_household for today\'s date and the people who can own tasks.'
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, { tools: TOOLS.map(publicTool) });
    case 'tools/call': {
      const result = await callTool(env, msg.params, fetchImpl);
      if (!result) return rpcError(msg.id, -32602, 'Unknown tool: ' + (msg.params && msg.params.name));
      return rpcResult(msg.id, result);
    }
    default:
      return rpcError(msg.id, -32601, 'Method not found: ' + msg.method);
  }
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts.length === 0) return new Response('House Bot MCP server', { status: 200 });

  if (parts[0] !== 'mcp' || parts.length !== 2 || !env.MCP_PATH_TOKEN || !timingSafeEqual(parts[1], env.MCP_PATH_TOKEN)) {
    return new Response('Not found', { status: 404 });
  }

  if (request.method === 'GET' || request.method === 'DELETE') {
    // Stateless server: no server-initiated SSE stream and no sessions.
    return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json(rpcError(null, -32700, 'Parse error'), 400);
  }

  if (Array.isArray(body)) {
    const responses = (await Promise.all(body.map((m) => handleRpc(env, m, fetchImpl)))).filter(Boolean);
    return responses.length ? json(responses) : new Response(null, { status: 202 });
  }
  const response = await handleRpc(env, body, fetchImpl);
  return response ? json(response) : new Response(null, { status: 202 });
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  }
};
