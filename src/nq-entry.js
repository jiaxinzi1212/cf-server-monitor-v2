import app, { MetricsBroadcaster as BaseMetricsBroadcaster } from './index.js'
import { loadSiteSettings } from './utils/settings.js'
import { checkAuth } from './middleware/auth.js'
import { parseTqReport, tqExternalUrl, tqReportPath, tqLocalResponse, storeTqReport, latestTqReport, getLatestTqReports } from './utils/tq-report.js'
import { LOCAL_IP_REPORT, LOCAL_NQ_REPORT, normalizeLocalReport, selectReportStorage, localReportPath, externalReportUrl, readReportJson, localReportResponse, ensureReportTextColumn } from './utils/nq-local-report.js'

// Wrangler 需要在 Worker 入口文件中直接看到 Durable Object class。
export class MetricsBroadcaster extends BaseMetricsBroadcaster {}

let nqSchemaReady = false

const NQ_RUNTIME_SCRIPT = `<script data-cfsm-nq-runtime>
(() => {
  const BUTTON_CLASS = 'cfsm-nq-button'
  const TQ_BUTTON_CLASS = 'cfsm-tq-button'
  const ROW_CLASS = 'cfsm-nq-row'
  let nqServers = []
  let renderQueued = false

  function text(value) {
    return String(value ?? '').trim()
  }

  function findServerForCard(card) {
    const headerText = text(card.firstElementChild?.textContent || card.textContent)
    return nqServers.find(server => headerText.includes(text(server.name))) || null
  }

  function makeButton(server, tq = false) {
    const link = document.createElement('a')
    link.className = tq ? TQ_BUTTON_CLASS : BUTTON_CLASS
    link.href = (tq ? '/api/tq-open?id=' : '/api/nq-open?id=') + encodeURIComponent(server.id)
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    const timestamp = tq ? server.tq_updated_at : server.nq_updated_at
    const name = tq ? 'TcpQuality' : 'NodeQuality'
    link.title = timestamp ? name + ' · ' + new Date(Number(timestamp)).toLocaleString() : name
    link.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'gap:4px',
      'height:22px',
      'padding:0 7px',
      'border:1px solid rgba(16,185,129,.38)',
      'border-radius:4px',
      'background:rgba(16,185,129,.06)',
      'color:inherit',
      'font-size:11px',
      'line-height:1',
      'font-weight:600',
      'text-decoration:none',
      'cursor:pointer'
    ].join(';')

    const icon = document.createElement('span')
    icon.textContent = tq ? 'T' : 'N'
    icon.style.cssText = 'font-weight:800;color:' + (tq ? '#38bdf8' : '#10b981') + ';font-size:12px'

    const label = document.createElement('span')
    label.textContent = tq ? 'TQ' : 'NQ'

    link.append(icon, label)
    link.addEventListener('click', event => event.stopPropagation())
    link.addEventListener('mousedown', event => event.stopPropagation())
    return link
  }

  function renderButtons() {
    for (const card of document.querySelectorAll('.node-card')) {
      const server = findServerForCard(card)
      const oldRow = card.querySelector('.' + ROW_CLASS)

      if (!server) {
        oldRow?.remove()
        continue
      }

      let row = oldRow
      if (!row) {
        row = document.createElement('div')
        row.className = ROW_CLASS
        row.style.cssText = 'display:flex;align-items:center;justify-content:flex-start;gap:6px;margin-top:8px;min-height:22px'

        // Emerald 的 CardX：第 1 个子元素是 header，第 2 个子元素是 content。
        // 放进 content 尾部，可以稳定显示在延迟/丢包色带下方。
        const content = card.children[1] || card
        content.appendChild(row)
      }

      for (const tq of [false, true]) {
        const cls = tq ? TQ_BUTTON_CLASS : BUTTON_CLASS
        const report = tq ? server.tq_url : server.nq_url
        let button = row.querySelector('.' + cls)
        if (!report) {
          button?.remove()
          continue
        }
        if (!button) {
          button = makeButton(server, tq)
          row.appendChild(button)
        } else {
          button.href = (tq ? '/api/tq-open?id=' : '/api/nq-open?id=') + encodeURIComponent(server.id)
          const timestamp = tq ? server.tq_updated_at : server.nq_updated_at
          const name = tq ? 'TcpQuality' : 'NodeQuality'
          button.title = timestamp ? name + ' · ' + new Date(Number(timestamp)).toLocaleString() : name
        }
      }
    }
  }

  function queueRender() {
    if (renderQueued) return
    renderQueued = true
    requestAnimationFrame(() => {
      renderQueued = false
      renderButtons()
    })
  }

  async function refreshReports() {
    try {
      const response = await fetch('/api/servers', {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      })
      if (!response.ok) return
      const data = await response.json()
      nqServers = (Array.isArray(data?.servers) ? data.servers : [])
        .filter(server => server && (server.nq_url || server.tq_url) && server.name)
        .sort((a, b) => text(b.name).length - text(a.name).length)
      queueRender()
    } catch (_) {
      // 页面本身仍可正常使用；下一轮会自动重试。
    }
  }

  function start() {
    const observer = new MutationObserver(queueRender)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    refreshReports()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }
})()
</script>`

async function injectNodeQualityRuntime(response, pathname) {
  if (!response || !response.ok) return response
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return response

  const contentType = response.headers.get('Content-Type') || ''
  if (!contentType.includes('text/html')) return response

  let html
  try {
    html = await response.text()
  } catch (_) {
    return response
  }

  if (html.includes('data-cfsm-nq-runtime')) {
    return new Response(html, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }

  const injected = html.includes('</body>')
    ? html.replace('</body>', `${NQ_RUNTIME_SCRIPT}</body>`)
    : `${html}${NQ_RUNTIME_SCRIPT}`

  const headers = new Headers(response.headers)
  headers.delete('Content-Length')
  headers.set('Cache-Control', 'no-cache')

  return new Response(injected, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

async function ensureNodeQualitySchema(db) {
  if (nqSchemaReady) return

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS nodequality_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id TEXT NOT NULL,
      report_url TEXT NOT NULL,
      tested_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )
  `).run()

  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_nodequality_reports_server_time
    ON nodequality_reports(server_id, tested_at DESC, id DESC)
  `).run()

  await ensureReportTextColumn(db)
  nqSchemaReady = true
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers
    }
  })
}

function nqRedirect(url) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      'Cache-Control': 'no-store'
    }
  })
}

function nqExpiredResponse() {
  return new Response(
    `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NQ 报告已失效</title>
<style>
body{
  margin:0;
  min-height:100vh;
  display:flex;
  align-items:center;
  justify-content:center;
  background:#0b1020;
  color:#e5e7eb;
  font-family:system-ui,-apple-system,sans-serif;
}
.box{
  width:min(520px,calc(100% - 40px));
  padding:32px;
  border:1px solid #334155;
  border-radius:12px;
  background:#111827;
}
h2{margin-top:0;color:#f87171}
p{line-height:1.8;color:#cbd5e1}
</style>
</head>
<body>
<div class="box">
<h2>NodeQuality 报告已失效</h2>
<p>NodeQuality 已返回 Record not found。</p>
<p>刷新监控页面后，该 NQ 按钮将不再显示。重新运行 NQ 后会自动恢复。</p>
</div>
</body>
</html>`,
    {
      status: 410,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    }
  )
}

async function handleNodeQualityOpen(request, env) {
  const url = new URL(request.url)
  const serverId = String(url.searchParams.get('id') || '').trim()

  if (!serverId) {
    return new Response('Missing server id', {
      status: 400,
      headers: {
        'Cache-Control': 'no-store'
      }
    })
  }

  const sys = await loadSiteSettings(env.DB)
  const isLoggedIn = await checkAuth(request, env, sys)
  if (sys.is_public !== 'true' && !isLoggedIn) return jsonResponse({ error: 'Unauthorized' }, 401)
  const server = await env.DB.prepare('SELECT id, name, is_hidden FROM servers WHERE id = ? LIMIT 1').bind(serverId).first()
  if (!server || (!isLoggedIn && Number(server.is_hidden) === 1)) return jsonResponse({ error: 'Server not found' }, 404)
  await ensureNodeQualitySchema(env.DB)

  const report = await env.DB.prepare(`
    SELECT report_url, report_text, tested_at
    FROM nodequality_reports
    WHERE server_id = ?
    ORDER BY tested_at DESC, id DESC
    LIMIT 1
  `).bind(serverId).first()

  if (!report || !report.report_url) {
    return nqExpiredResponse()
  }

  if (normalizeLocalReport(report.report_text)) return localReportResponse(report, server.name)
  const reportUrl = externalReportUrl(report.report_url)

  if (!reportUrl) {
    return nqExpiredResponse()
  }

  return nqRedirect(reportUrl)
}
function normalizeTestedAt(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return Date.now()
  const ms = number < 10_000_000_000 ? Math.trunc(number * 1000) : Math.trunc(number)
  return Number.isFinite(new Date(ms).getTime()) ? ms : Date.now()
}

async function handleNodeQualityReport(request, env) {
  let body
  try {
    body = await readReportJson(request)
  } catch (error) {
    if (error instanceof RangeError) return jsonResponse({ error: 'Report request too large', code: 413 }, 413)
    return jsonResponse({ error: 'Invalid JSON', code: 400 }, 400)
  }

  const serverId = String(body?.id || '').trim()
  const secret = String(body?.secret || '')
  const { reportText, reportUrl, mode } = selectReportStorage(body)
  const testedAt = normalizeTestedAt(body?.tested_at)

  if (!serverId) {
    return jsonResponse({ error: 'Missing server id', code: 400 }, 400)
  }
  if (!env.API_SECRET || secret !== env.API_SECRET) {
    return jsonResponse({ error: 'Invalid secret', code: 401 }, 401)
  }
  if (!reportUrl) {
    return jsonResponse({ error: 'Invalid report URL or incomplete local quality report', code: 400 }, 400)
  }

  await ensureNodeQualitySchema(env.DB)

  const server = await env.DB.prepare(
    'SELECT id, name FROM servers WHERE id = ? LIMIT 1'
  ).bind(serverId).first()

  if (!server) {
    return jsonResponse({ error: 'Server not found', code: 404 }, 404)
  }

  const now = Date.now()
  await env.DB.prepare(`
    INSERT INTO nodequality_reports (server_id, report_url, tested_at, created_at, report_text)
    VALUES (?, ?, ?, ?, ?)
  `).bind(serverId, reportUrl, testedAt, now, reportText || null).run()

  // 每台服务器最多保留最近 24 份（按每月两次约等于一年历史）。
  await env.DB.prepare(`
    DELETE FROM nodequality_reports
    WHERE server_id = ?
      AND id NOT IN (
        SELECT id FROM nodequality_reports
        WHERE server_id = ?
        ORDER BY tested_at DESC, id DESC
        LIMIT 24
      )
  `).bind(serverId, serverId).run()

  return jsonResponse({
    success: true,
    id: serverId,
    name: server.name || '',
    report_url: mode === 'local' ? localReportPath(serverId) : reportUrl,
    report_mode: mode,
    tested_at: testedAt
  })
}

async function handleTcpQualityOpen(request, env) {
  const id = String(new URL(request.url).searchParams.get('id') || '').trim()
  if (!id) return jsonResponse({error:'Missing server id'},400)
  const sys = await loadSiteSettings(env.DB)
  const isLoggedIn = await checkAuth(request, env, sys)
  if (sys.is_public !== 'true' && !isLoggedIn) return jsonResponse({error:'Unauthorized'},401)
  const server = await env.DB.prepare('SELECT id, name, is_hidden FROM servers WHERE id = ? LIMIT 1').bind(id).first()
  if (!server || (!isLoggedIn && Number(server.is_hidden) === 1)) return jsonResponse({error:'Server not found'},404)
  const report = await latestTqReport(env.DB,id)
  if (report && parseTqReport(report.report_text)) return tqLocalResponse(report,server.name)
  const backup = tqExternalUrl(report?.report_url)
  return backup ? nqRedirect(backup) : jsonResponse({error:'TQ report unavailable'},404)
}

async function handleTcpQualityReport(request, env) {
  let body
  try {
    body = await readReportJson(request)
  } catch(error) {
    return error instanceof RangeError
      ? jsonResponse({error:'Report request too large'},413)
      : jsonResponse({error:'Invalid JSON'},400)
  }
  const id = String(body?.id || '').trim()
  if (!id) return jsonResponse({error:'Missing server id'},400)
  if (!env.API_SECRET || String(body?.secret || '') !== env.API_SECRET) return jsonResponse({error:'Invalid secret'},401)
  const parsed = parseTqReport(body?.report_text)
  const backup = tqExternalUrl(body?.report_url)
  // This integration only stores a complete Guangdong IPv4 report. The three
  // rows must be separate carriers; failed measurements remain real results.
  const groups = parsed?.groups || []
  const carriers = groups[0]?.rows.map(row => row[0].match(/(电信|联通|移动)(?:失败)?$/)?.[1]) || []
  if (groups.length !== 1 || groups[0].heading !== 'IPv4' || carriers.length !== 3 ||
      new Set(carriers).size !== 3 || carriers.some(carrier => !carrier)) {
    return jsonResponse({error:'Invalid or incomplete Guangdong three-carrier TQ table'},400)
  }
  const server = await env.DB.prepare('SELECT id, name FROM servers WHERE id = ? LIMIT 1').bind(id).first()
  if (!server) return jsonResponse({error:'Server not found'},404)
  const testedAt = normalizeTestedAt(body?.tested_at)
  await storeTqReport(env.DB,id,parsed,backup,testedAt)
  return jsonResponse({success:true,id,name:server.name || '',report_url:tqReportPath(id),report_mode:'local',tested_at:testedAt})
}

async function getLatestReports(db) {
  await ensureNodeQualitySchema(db)

  const { results = [] } = await db.prepare(`
    SELECT server_id, report_url, tested_at, has_local_report
    FROM (
      SELECT
        server_id,
        report_url,
        tested_at,
        CASE WHEN report_text IS NOT NULL AND length(report_text) > 0 THEN 1 ELSE 0 END AS has_local_report,
        ROW_NUMBER() OVER (
          PARTITION BY server_id
          ORDER BY tested_at DESC, id DESC
        ) AS rn
      FROM nodequality_reports
    )
    WHERE rn = 1
  `).all()

  return new Map(results.map(row => [String(row.server_id), {
    nq_url: Number(row.has_local_report) === 1 || [LOCAL_IP_REPORT, LOCAL_NQ_REPORT].includes(row.report_url) ? localReportPath(row.server_id) : row.report_url,
    nq_updated_at: Number(row.tested_at) || 0
  }]))
}

function attachLatestReport(server, reports) {
  if (!server || typeof server !== 'object') return server
  const report = reports.get(String(server.id))
  if (!report) return server
  server.nq_url = report.nq_url
  server.nq_updated_at = report.nq_updated_at
  return server
}

async function enrichDashboardResponse(response, env, path) {
  if (!response || !response.ok) return response
  const contentType = response.headers.get('Content-Type') || ''
  if (!contentType.includes('application/json')) return response

  let data
  try {
    data = await response.clone().json()
  } catch (_) {
    return response
  }

  const reports = await getLatestReports(env.DB)
  let tqReports = new Map()
  try {
    tqReports = await getLatestTqReports(env.DB)
  } catch (error) {
    // An isolated TQ storage error must not break existing NQ/CF dashboard.
    console.warn('[TcpQuality] failed to enrich dashboard:', error?.message || error)
  }
  const attach = server => {
    attachLatestReport(server, reports)
    if (server && typeof server === 'object') {
      const report = tqReports.get(String(server.id))
      if (report) Object.assign(server, report)
    }
  }

  if (path === '/api/servers' && Array.isArray(data?.servers)) {
    data.servers.forEach(attach)
  } else if (path === '/api/server' && data && typeof data === 'object') {
    attach(data)
  } else {
    return response
  }

  const headers = new Headers(response.headers)
  headers.set('Content-Type', 'application/json; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  headers.delete('Content-Length')

  return new Response(JSON.stringify(data), {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/api/nq-open') {
      return handleNodeQualityOpen(request, env)
    }
    if (request.method === 'POST' && url.pathname === '/api/nq-report') {
      return handleNodeQualityReport(request, env)
    }

    if (request.method === 'GET' && url.pathname === '/api/tq-open') {
      return handleTcpQualityOpen(request, env)
    }
    if (request.method === 'POST' && url.pathname === '/api/tq-report') {
      return handleTcpQualityReport(request, env)
    }

    let response = await app.fetch(request, env, ctx)

    if (
      request.method === 'GET' &&
      (url.pathname === '/api/servers' || url.pathname === '/api/server')
    ) {
      try {
        return await enrichDashboardResponse(response, env, url.pathname)
      } catch (error) {
        console.warn('[NodeQuality] failed to enrich dashboard response:', error?.message || error)
      }
    }

    if (request.method === 'GET') {
      try {
        response = await injectNodeQualityRuntime(response, url.pathname)
      } catch (error) {
        console.warn('[NodeQuality] failed to inject theme runtime:', error?.message || error)
      }
    }

    return response
  },

  async scheduled(event, env, ctx) {
    return app.scheduled(event, env, ctx)
  }
}
