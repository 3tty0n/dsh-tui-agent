import http from 'node:http'
import { listAgents, listMessages } from './hub.js'
import { listClaims, listTasks } from './collab.js'

export function dashboardState() {
  return {
    generated_at: new Date().toISOString(),
    agents: listAgents({ includeStale: true }),
    messages: listMessages({ limit: 100 }),
    claims: listClaims({ includeExpired: true }),
    tasks: listTasks({ limit: 100 }),
  }
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mcp-agent-postbox</title>
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
  body { margin: 0; padding: 20px; background: #f6f7f9; color: #1b1f24; }
  @media (prefers-color-scheme: dark) { body { background: #15171a; color: #e6e8eb; } table { background: #1d2024; } th { background: #252a30; } td, th { border-color: #30363d; } }
  h1 { font-size: 20px; margin: 0 0 4px; }
  header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 18px; }
  #updated { font-size: 12px; opacity: .65; }
  h2 { font-size: 15px; margin: 22px 0 8px; }
  .count { font-weight: normal; opacity: .6; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; background: #fff; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e3e6ea; vertical-align: top; }
  th { position: sticky; top: 0; background: #eef0f3; font-weight: 600; }
  td { white-space: pre-wrap; word-break: break-word; max-width: 520px; }
  .pill { display: inline-block; padding: 1px 6px; border-radius: 999px; background: #e3e8ef; }
  .offline { opacity: .55; }
</style>
</head>
<body>
<header><h1>mcp-agent-postbox</h1><span id="updated">loading…</span></header>
<h2>Agents <span class="count" id="agents-count"></span></h2>
<table><thead><tr><th>id</th><th>kind</th><th>transport</th><th>status</th><th>role</th><th>state</th><th>session</th><th>cwd</th><th>unread</th></tr></thead><tbody id="agents"></tbody></table>
<h2>Tasks <span class="count" id="tasks-count"></span></h2>
<table><thead><tr><th>id</th><th>status</th><th>assignee</th><th>title</th><th>tags</th><th>updated</th></tr></thead><tbody id="tasks"></tbody></table>
<h2>Path claims <span class="count" id="claims-count"></span></h2>
<table><thead><tr><th>id</th><th>agent</th><th>paths</th><th>note</th><th>expires</th></tr></thead><tbody id="claims"></tbody></table>
<h2>Messages <span class="count" id="messages-count"></span></h2>
<table><thead><tr><th>sent</th><th>from</th><th>to</th><th>message</th><th>thread</th><th>target</th></tr></thead><tbody id="messages"></tbody></table>
<script>
async function refresh() {
  try {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    render(await response.json());
  } catch (error) {
    document.getElementById('updated').textContent = 'refresh failed: ' + error.message;
  }
}
function fill(id, rows) {
  const body = document.getElementById(id);
  body.textContent = '';
  for (const cells of rows) {
    const tr = document.createElement('tr');
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value === null || value === undefined ? '' : String(value);
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
}
function render(state) {
  document.getElementById('updated').textContent = 'updated ' + state.generated_at;
  document.getElementById('agents-count').textContent = '(' + state.agents.length + ')';
  fill('agents', state.agents.map((a) => [a.agent_id, a.kind, a.transport, a.status + (a.transport === 'mailbox' && !a.live ? ' (offline)' : ''), a.role, a.agent_state, a.session_id, a.cwd, a.unread_count]));
  document.getElementById('tasks-count').textContent = '(' + state.tasks.length + ')';
  fill('tasks', state.tasks.map((t) => [t.task_id, t.status, t.assignee, t.title, (t.tags || []).join(', '), t.updated_at]));
  document.getElementById('claims-count').textContent = '(' + state.claims.length + ')';
  fill('claims', state.claims.map((c) => [c.claim_id, c.agent_id, (c.paths || []).join('\\n'), c.note, c.expires_at]));
  document.getElementById('messages-count').textContent = '(' + state.messages.length + ')';
  fill('messages', state.messages.map((m) => [m.sent_at, m.from, m.to, m.message, m.reply_to, m.target_kind]));
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`

export function startDashboardServer({ host = '127.0.0.1', port = 8787 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, `http://${request.headers.host || `${host}:${port}`}`)
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Method not allowed\n')
        return
      }
      if (url.pathname === '/api/state') {
        const body = JSON.stringify(dashboardState())
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(`${body}\n`)
        return
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(DASHBOARD_HTML)
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('Not found\n')
    })
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = address && typeof address === 'object' ? address.port : port
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}/`,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose())
          }),
      })
    })
  })
}
