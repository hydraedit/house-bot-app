# House Bot MCP server (for Claude Duet)

A Cloudflare Worker that exposes the House Bot task list as an MCP connector.
Claude Duet uses the same connectors as the rest of Claude, so once this is
added as a custom connector you can ask Duet (or Claude on web, desktop or
phone) things like "what's overdue?", "add 'clean gutters' for Saturday,
high priority" or "mark the lawn done", and it reads and writes the same
Google Sheet as the Telegram bot.

```
Claude Duet ──MCP──▶ house-bot-mcp Worker ──POST ?api=1──▶ Apps Script ──▶ Sheet
Telegram    ──webhook──────────────────────────────────▶ Apps Script ──▶ Sheet
```

Every change Duet makes goes through the same Apps Script functions as
Telegram capture (validation, priority-conflict warnings, recurrence, the
activity log behind `/history` and `/undo`), and by default its task card is
posted or refreshed in the family Telegram chat.

## Tools

| Tool | What it does |
| --- | --- |
| `get_household` | People who can own tasks, who Duet acts as, today's date, allowed values |
| `list_tasks` | Open tasks (filter by owner or text; optionally include done) |
| `get_task` | One task with subtasks and recent history |
| `add_tasks` | Create one or more tasks |
| `update_task` | Change title, notes, owner, due, priority, effort, context, waiting_on, horizon, parent |
| `complete_task` | Mark done (recurring tasks reopen with the next due date) |
| `snooze_task` | Push the due date out N days |
| `set_recurrence` | Set an RRULE |
| `archive_task` | Remove from the active list without completing |

## Setup

1. Apply the Apps Script changes in [`../apps-script/README.md`](../apps-script/README.md).
2. Deploy the Worker:

   ```sh
   cd duet-mcp
   npx wrangler login
   npx wrangler secret put APPS_SCRIPT_URL   # the web app /exec URL
   npx wrangler secret put DUET_API_KEY      # same as the script property
   npx wrangler secret put MCP_PATH_TOKEN    # e.g. openssl rand -hex 24
   npx wrangler deploy
   ```

3. In Claude, go to Settings > Connectors > Add custom connector, name it
   "House Bot", and use the URL
   `https://house-bot-mcp.<your-subdomain>.workers.dev/mcp/<MCP_PATH_TOKEN>`.
   Leave the OAuth fields empty. Duet picks the connector up automatically.

## Security

The connector has no OAuth; the unguessable `MCP_PATH_TOKEN` in its URL is the
credential, so treat that URL like a password. Anyone with it can read and
change household tasks (not calendars, reminders or anything else). To revoke
it, set a new `MCP_PATH_TOKEN` and update the connector URL. The Apps Script
endpoint separately requires `DUET_API_KEY`, which never leaves the Worker.

## Tests

```sh
npm test
```
