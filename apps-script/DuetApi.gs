/**
 * Duet API: a key-authenticated JSON endpoint so Claude Duet (and any
 * other Claude surface with the "House Bot" connector) can read and
 * manage the same task list Telegram uses.
 *
 *   doPost ?api=1   body: { key, action, ...args }
 *
 * Paste this file into the House Bot Apps Script project as a new
 * script file named DuetApi, add the one-line routing change to doPost
 * in Webhook (see apps-script/README.md), set the script properties
 * below, and redeploy the existing web app deployment (Deploy > Manage
 * deployments > edit > New version) so the /exec URL stays the same.
 *
 * Script properties:
 *   DUET_API_KEY            required. Long random string; the MCP
 *                           Worker sends it with every call.
 *   DUET_ACTOR_ID           optional. Telegram user id that Duet's
 *                           changes are attributed to (activity log,
 *                           priority_set_by, completed_by). Defaults
 *                           to USER_A_ID.
 *   DUET_MIRROR_TO_TELEGRAM optional, default 'true'. Posts or refreshes
 *                           the task's Telegram card in FAMILY_CHAT_ID
 *                           after each Duet change, so the household
 *                           chat stays the shared record.
 *
 * Every write goes through the same exec* tool functions Telegram
 * capture and the Mini App use, so enum validation, priority-conflict
 * detection, recurrence reopening, subtask nudges and the activity log
 * (and therefore /undo and /history) behave identically.
 */

function handleDuetApiRequest(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'bad request' });
  }

  const expected = prop('DUET_API_KEY');
  if (!expected) return jsonResponse({ ok: false, error: 'Duet API disabled: DUET_API_KEY not set' });
  if (!body || !constantTimeEquals(String(body.key || ''), expected)) {
    return jsonResponse({ ok: false, error: 'unauthorized' });
  }

  const actorId = String(prop('DUET_ACTOR_ID') || prop('USER_A_ID') || 'duet');
  const ctx = createOpsContext();
  try {
    const out = runDuetAction(body, actorId);
    if (out.mirror && out.mirror.length) mirrorDuetChangesToTelegram(out.mirror, ctx);
    opsLog(ctx, 'info', 'Duet ' + body.action + ' ok');
    return jsonResponse({ ok: true, result: out.result });
  } catch (err) {
    console.error(err);
    opsLog(ctx, 'error', 'Duet ' + body.action + ' failed: ' + ((err && err.message) || err));
    return jsonResponse({ ok: false, error: String((err && err.message) || err) });
  } finally {
    flushOps(ctx);
  }
}

function constantTimeEquals(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns { result, mirror: [taskIds to refresh on Telegram] }. Throws on failure. */
function runDuetAction(body, actorId) {
  const cid = 'duet-' + Utilities.getUuid().slice(0, 8);
  switch (body.action) {
    case 'household':
      return { result: duetHousehold(), mirror: [] };

    case 'list_tasks':
      return { result: duetListTasks(body), mirror: [] };

    case 'get_task': {
      const task = getTaskById(String(body.task_id));
      if (!task) throw new Error('unknown task_id ' + body.task_id);
      const children = getChildTasks(task.id);
      const history = getRecentActivityForTask(task.id, 15).map(function (a) {
        return { ts: safeTimestamp(a.ts), actor: getUserDisplayName(a.actor), type: a.type, body: a.body };
      });
      return {
        result: Object.assign(duetTaskView(task), {
          subtasks: children.map(duetTaskView),
          history: history
        }),
        mirror: []
      };
    }

    case 'add_tasks': {
      const tasks = (body.tasks || []).map(function (t) {
        return Object.assign({}, t, { owner: resolveOwnerId(t.owner) });
      });
      if (!tasks.length) throw new Error('add_tasks needs at least one task');
      const r = withLock(function () { return execAddTask({ tasks: tasks }, actorId, cid, {}); });
      if (!r.ok) throw new Error(r.summary || 'add failed');
      return {
        result: { created: r.created.map(function (c) { return duetTaskView(c.task); }), rejections: r.rejections },
        mirror: r.created.map(function (c) { return c.task.id; })
      };
    }

    case 'update_task': {
      const fields = Object.assign({}, body.fields || {});
      delete fields.status; // completion/archival have their own actions
      if (fields.owner !== undefined) fields.owner = resolveOwnerId(fields.owner);
      if (!Object.keys(fields).length) throw new Error('update_task needs at least one field');
      const r = withLock(function () {
        return execUpdateTask({ task_id: String(body.task_id), fields: fields }, actorId, cid);
      });
      if (!r.ok) throw new Error(r.summary || 'update failed');
      return {
        result: { task: duetTaskView(r.task), priorityConflict: r.priorityConflict || null, rejections: r.rejections },
        mirror: [r.task.id]
      };
    }

    case 'complete_task': {
      const r = withLock(function () { return execCompleteTask({ task_id: String(body.task_id) }, actorId, cid); });
      if (!r.ok) throw new Error(r.summary || 'complete failed');
      return {
        result: {
          task: duetTaskView(r.task),
          recurring: r.task.status === 'open',
          next_due: r.task.status === 'open' ? safeDateString(r.task.due) : '',
          parentReadyToComplete: r.parentReadyToComplete ?
            { id: r.parentReadyToComplete.id, title: r.parentReadyToComplete.title } : null
        },
        mirror: [r.task.id]
      };
    }

    case 'snooze_task': {
      const days = parseInt(body.days, 10);
      if (!days || days < 1 || days > 365) throw new Error('invalid days: ' + body.days);
      const task = getTaskById(String(body.task_id));
      if (!task) throw new Error('unknown task_id ' + body.task_id);
      const newDue = addDaysToDueString(safeDateString(task.due), days);
      const r = withLock(function () {
        return execUpdateTask({ task_id: String(task.id), fields: { due: newDue } }, actorId, cid);
      });
      if (!r.ok) throw new Error(r.summary || 'snooze failed');
      return { result: { task: duetTaskView(r.task) }, mirror: [r.task.id] };
    }

    case 'archive_task': {
      const r = withLock(function () { return execArchiveTask({ task_id: String(body.task_id) }, actorId, cid); });
      if (!r.ok) throw new Error(r.summary || 'archive failed');
      return { result: { task_id: String(body.task_id), archived: true }, mirror: [] };
    }

    case 'set_recurrence': {
      if (!body.rrule) throw new Error('set_recurrence needs rrule');
      const r = withLock(function () {
        return execSetRecurrence({ task_id: String(body.task_id), rrule: String(body.rrule) }, actorId, cid);
      });
      if (!r.ok) throw new Error(r.summary || 'set_recurrence failed');
      return { result: { task: duetTaskView(r.task) }, mirror: [r.task.id] };
    }

    default:
      throw new Error('unknown action: ' + body.action);
  }
}

function duetHousehold() {
  const people = [prop('USER_A_ID'), prop('USER_B_ID')].filter(Boolean).map(function (id) {
    return { id: String(id), name: getUserDisplayName(id) };
  });
  const actorId = String(prop('DUET_ACTOR_ID') || prop('USER_A_ID') || '');
  return {
    people: people,
    duet_acts_as: actorId ? getUserDisplayName(actorId) : '',
    today: Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd'),
    timezone: 'America/Los_Angeles',
    vocab: { status: VOCAB.STATUS, priority: VOCAB.PRIORITY, effort: VOCAB.EFFORT, context: VOCAB.CONTEXT, horizon: VOCAB.HORIZON }
  };
}

function duetListTasks(body) {
  const includeDone = body.include_done === true;
  const owner = body.owner ? resolveOwnerId(body.owner) : '';
  const query = body.query ? String(body.query).toLowerCase() : '';
  const tasks = getAllTasks().filter(function (t) {
    if (!includeDone && (t.status === 'done' || t.status === 'dropped')) return false;
    if (owner && String(t.owner) !== owner) return false;
    if (query && (String(t.title) + ' ' + String(t.detail || '')).toLowerCase().indexOf(query) < 0) return false;
    return true;
  });
  return tasks.map(duetTaskView);
}

function duetTaskView(t) {
  return {
    id: String(t.id),
    title: t.title,
    detail: t.detail || '',
    status: t.status,
    owner: t.owner_name || '',
    owner_id: t.owner ? String(t.owner) : '',
    due: safeDateString(t.due),
    bucket: classifyDueBucket(t.due, t.horizon),
    priority: t.priority || '',
    priority_set_by: t.priority_set_by || '',
    effort: t.effort || '',
    context: t.context || '',
    waiting_on: t.waiting_on || '',
    recurrence: t.recurrence || '',
    horizon: t.horizon || '',
    parent_id: t.parent_id ? String(t.parent_id) : '',
    last_update: t.last_update || ''
  };
}

/** Accepts a Telegram id or a display name ("Todd"), case-insensitive. '' clears the owner. */
function resolveOwnerId(owner) {
  if (owner === undefined || owner === null) return undefined;
  const s = String(owner).trim();
  if (!s) return '';
  const ids = getAllowedUserIds();
  if (ids.indexOf(s) >= 0) return s;
  const match = ids.filter(function (id) { return getUserDisplayName(id).toLowerCase() === s.toLowerCase(); })[0];
  if (match) return match;
  throw new Error('unknown owner "' + s + '": use a name or id from get_household');
}

function safeTimestamp(v) {
  if (Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime())) {
    return Utilities.formatDate(v, 'America/Los_Angeles', "yyyy-MM-dd'T'HH:mm");
  }
  return String(v || '');
}

/**
 * Keeps Telegram in step with Duet: posts a card for a new task, or
 * edits the existing card in place. Runs after the write lock is
 * released (postOrUpdateCard takes the lock itself). Never fails the
 * request — the write already succeeded.
 */
function mirrorDuetChangesToTelegram(taskIds, ctx) {
  if (prop('DUET_MIRROR_TO_TELEGRAM') === 'false') return;
  const chatId = prop('FAMILY_CHAT_ID');
  if (!chatId) return;
  taskIds.forEach(function (id) {
    try {
      const task = getTaskById(String(id));
      if (task) postOrUpdateCard(task, task.card_chat_id || chatId, ctx);
    } catch (err) {
      opsLog(ctx, 'error', 'Duet mirror to Telegram failed for task ' + id + ': ' + ((err && err.message) || err));
    }
  });
}
