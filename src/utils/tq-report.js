// TcpQuality speedtest reports are isolated from NodeQuality history.
// Parse only the final upstream speedtest table, not installation/debug output.
export const MAX_TQ_REPORT_BYTES = 32 * 1024
const HEAD = '单线程测速'
const NOTE = '注：代理速度由回程速度+下载速度的短板决定。'
const SCHEMA = new WeakSet()

export function tqExternalUrl(value) {
  if (typeof value !== 'string') return ''
  const url = value.trim()
  return /^https:\/\/tcpquality\.ibsgss\.uk\/r\/[A-Za-z0-9_-]{1,128}\/?$/i.test(url) ? url.replace(/\/$/, '') : ''
}

export function tqReportPath(id) {
  return '/api/tq-open?id=' + encodeURIComponent(String(id))
}

function stripControls(value) {
  return value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

const DOMESTIC_HEADER = ['回程重传','回程速度','去程速度','回程延迟','去程延迟']
const INTERNATIONAL_HEADER = ['下载重传','下载速度','上传速度','下载延迟','上传延迟']
const SPEED = /^(?:\d+(?:\.\d+)?Mbps|failed|fail|-)$/i
const RETRANS = /^(?:\d+(?:\.\d+)?%?|\d+|failed|fail|-)$/i
const LATENCY = /^(?:\d+(?:\.\d+)?ms|failed|fail|-)$/i

export function parseTqReport(value) {
  if (typeof value !== 'string' || new TextEncoder().encode(value).length > MAX_TQ_REPORT_BYTES) return null
  const lines = stripControls(value).split('\n').map(line => line.trim()).filter(Boolean)
  if (lines[0] !== HEAD || lines.at(-1) !== NOTE) return null
  const groups = []
  let group = null
  let count = 0
  for (const line of lines.slice(1, -1)) {
    const cells = line.split(/\s{2,}/)
    const type = cells[0]
    const header = type === '国际方向' ? INTERNATIONAL_HEADER :
      (type === 'IPv4' || type === 'IPv6') ? DOMESTIC_HEADER : null
    if (header && cells.length === 6 && header.every((name, i) => cells[i+1] === name)) {
      group = {heading: type, columns: cells, rows: []}
      groups.push(group)
      if (groups.length > 24) return null
      continue
    }
    if (!group || cells.length !== 6 || !cells[0] || cells[0].length > 100 ||
        !RETRANS.test(cells[1]) || !SPEED.test(cells[2]) || !SPEED.test(cells[3]) ||
        !LATENCY.test(cells[4]) || !LATENCY.test(cells[5])) return null
    group.rows.push(cells)
    if (++count > 100) return null
  }
  if (!count || groups.some(item => !item.rows.length)) return null
  // Preserve actual rows including failed/unavailable measurements.
  const text = [HEAD, ...groups.flatMap(item => [
    item.columns.join('  '), ...item.rows.map(row => row.join('  '))
  ]), NOTE].join('\n')
  return {text, groups}
}

export function parseGuangdongTqReport(value) {
  const parsed = parseTqReport(value)
  const groups = parsed?.groups || []
  const carriers = groups[0]?.rows.map(row => row[0].match(/(电信|联通|移动)(?:失败)?$/)?.[1]) || []
  if (groups.length !== 1 || groups[0].heading !== 'IPv4' || carriers.length !== 3 ||
      new Set(carriers).size !== 3 || carriers.some(carrier => !carrier)) return null
  return parsed
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  })[ch])
}

// Match upstream thresholds for the unrestricted speedtest, no invented scores.
function metricClass(value, index) {
  if (/^(?:fail(?:ed)?)$/i.test(value)) return 'bad'
  if (value === '-') return 'muted'
  const n = parseFloat(value)
  if (index === 1) return value.endsWith('%') ? (n >= 20 ? 'bad' : n > 10 ? 'warn' : 'good')
    : (n > 999 ? 'bad' : n >= 100 ? 'warn' : 'good')
  if (index === 2 || index === 3) return n <= 20 ? 'bad' : n <= 150 ? 'warn' : 'good'
  if (index === 4 || index === 5) return n > 240 ? 'bad' : n > 150 ? 'warn' : 'good'
  return 'node'
}

export function tqLocalResponse(report, serverName) {
  const parsed = parseGuangdongTqReport(report.report_text)
  if (!parsed) return new Response('Report unavailable', {status:404,headers:{'Cache-Control':'no-store'}})
  const backup = tqExternalUrl(report.report_url)
  const time = new Date(Number(report.tested_at))
  const date = Number.isFinite(time.getTime()) ? new Intl.DateTimeFormat('zh-CN',{
    timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
  }).format(time) : '未知'
  const table = parsed.groups.map(g => '<thead><tr>' +
    g.columns.map(c => '<th scope="col">'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+
    g.rows.map(row => '<tr>'+row.map((value,i)=>'<td class="'+metricClass(value,i)+'">'+esc(value)+'</td>').join('')+'</tr>').join('')+'</tbody>').join('')
  const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>TcpQuality · 广东三网单线程测速</title><style>'+
    ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:12px;background:#151515;color:#e4e4e4;font:14px/1.35 ui-monospace,Consolas,"Noto Sans Mono CJK SC",monospace}main{max-width:960px;margin:auto}.meta{font:12px/1.5 system-ui,sans-serif;color:#bbb;margin-bottom:8px}.meta a,th,.node{color:#42a5af}.terminal{background:#1e1e1e;padding:18px;overflow-x:auto;border-radius:5px}h1{font-size:16px;color:#42c6cf;margin:0 0 8px}table{border-collapse:collapse;min-width:80ch}th,td{font-weight:400;text-align:right;padding:2px 10px;white-space:nowrap}th{padding-top:10px}td:first-child,th:first-child{text-align:left}.good{color:#a4cf62}.warn{color:#e8c44c}.bad{color:#ff6969}.muted{color:#999}.note{color:#aaa}details{margin-top:8px}pre{white-space:pre;overflow-x:auto}'+
    '</style><body><main><div class="meta">TcpQuality · '+esc(serverName)+' · '+esc(date)+' (北京时间) · CF 自主存储'+
    (backup?' · <a href="'+esc(backup)+'" target="_blank" rel="noopener noreferrer">第三方备用报告</a>':'')+
    '</div><article class="terminal"><h1>广东三网 · IPv4 单线程测速</h1><table>'+table+'</table><p class="note">'+esc(NOTE)+'</p></article>'+
    '<details><summary>查看原始测速表</summary><pre>'+esc(parsed.text)+'</pre></details></main></body></html>'
  return new Response(html,{headers:{
    'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
    'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'
  }})
}

export async function ensureTqSchema(db) {
  if (SCHEMA.has(db)) return
  await db.prepare('CREATE TABLE IF NOT EXISTS tcpquality_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, server_id TEXT NOT NULL, report_url TEXT NOT NULL, report_text TEXT, tested_at INTEGER NOT NULL, created_at INTEGER NOT NULL)').run()
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_tcpquality_reports_server_time ON tcpquality_reports(server_id, tested_at DESC, id DESC)').run()
  SCHEMA.add(db)
}

export async function storeTqReport(db, serverId, parsed, externalUrl, testedAt) {
  await ensureTqSchema(db)
  await db.prepare('INSERT INTO tcpquality_reports (server_id, report_url, report_text, tested_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(serverId,externalUrl || 'local:tcpquality',parsed?.text || null,testedAt,Date.now()).run()
  await db.prepare('DELETE FROM tcpquality_reports WHERE server_id = ? AND id NOT IN (SELECT id FROM tcpquality_reports WHERE server_id = ? ORDER BY tested_at DESC, id DESC LIMIT 24)')
    .bind(serverId,serverId).run()
}

export async function latestTqReport(db, serverId) {
  await ensureTqSchema(db)
  return db.prepare('SELECT report_url, report_text, tested_at FROM tcpquality_reports WHERE server_id = ? ORDER BY tested_at DESC, id DESC LIMIT 1').bind(serverId).first()
}

export async function getLatestTqReports(db) {
  await ensureTqSchema(db)
  const {results=[]}=await db.prepare('SELECT server_id, tested_at FROM (SELECT server_id, tested_at, ROW_NUMBER() OVER (PARTITION BY server_id ORDER BY tested_at DESC, id DESC) AS rn FROM tcpquality_reports) WHERE rn=1').all()
  return new Map(results.map(row=>[String(row.server_id),{tq_url:tqReportPath(row.server_id),tq_updated_at:Number(row.tested_at)||0}]))
}
