import { parseTqCsvV2 } from './tq-v2.js'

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
  if (typeof value === 'string' && value.startsWith('CFSM TQ CSV v2\n')) return parseTqCsvV2(value)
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
  function renderTable(columns, rows, classes) {
    return '<div class="table-wrap"><table><thead><tr>' +
      columns.map(c=>'<th scope="col">'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+
      rows.map(row=>'<tr>'+row.map((v,i)=>'<td class="'+classes(v,i,row)+'">'+esc(v)+'</td>').join('')+'</tr>').join('')+
      '</tbody></table></div>'
  }
  const absent = message => '<p class="muted missing">'+esc(message)+'</p>'
  const table = parsed.groups.map(g => renderTable(g.columns,g.rows,metricClass)).join('')
  const quality = parsed.quality || []
  const intl = parsed.intl || []
  const tcp = parsed.tcp || []
  const qClass = (v,i,row) => {
    if(i===0||i===4)return 'node'
    if(i===1)return row[1]==='OK'?'good':row[1]==='SKIP'?'muted':'bad'
    if(row[1]!=='OK'||v==='-')return 'muted'
    if(i===2)return parseFloat(v)===0?'good':parseFloat(v)<100?'warn':'bad'
    return parseFloat(v)>200?'bad':parseFloat(v)>100?'warn':'good'
  }
  const qTables = ['IPv4','IPv6'].map(family => {
    const rows = quality.filter(q=>q.family===family)
      .map(q=>[q.carrier,q.status,q.status==='OK'?q.loss:'-',q.status==='OK'?q.latency:'-',q.route])
    return '<h3>'+family+' · 广东三网 TCP 探测</h3>'+
      (rows.length?renderTable(['运营商','状态','重传/丢包','平均延迟','回程线路'],rows,qClass):
        absent('该地址族未采集到有效三网探测记录。'))
  }).join('')
  const webRows=intl.map(q=>[q.node,q.family,q.category,q.status,q.status==='OK'?q.latency:'-',q.loss])
  const tcpRows=tcp.map(q=>[q.region,q.node,q.family,q.direction==='download'?'下载':'上传',q.status,q.status==='OK'?q.latency:'-',q.status==='OK'?q.retrans:'-'])
  const intlClass=(v,i,row) => {
    if(v==='-')return 'muted'
    if(/^(?:FAIL|FAILED|ERROR|TIMEOUT)$/i.test(v))return 'bad'
    if(v==='SKIP')return 'muted'
    if(v==='OK')return 'good'
    if(/ms$/.test(v)){
      const n=parseFloat(v)
      if(n<0)return 'bad'
      const isCdn=row[2]==='CDN'
      return n>(isCdn?10:200)?'bad':n>(isCdn?2:100)?'warn':'good'
    }
    if(/%$/.test(v))return parseFloat(v)>=100?'bad':parseFloat(v)>0?'warn':'good'
    return 'node'
  }
  const config = parsed.config
  const backupLink = backup?' · <a href="'+esc(backup)+'" target="_blank" rel="noopener noreferrer">第三方原版报告</a>':''
  const speedNote = '<p class="note">注：回程速度为 VPS 上传方向，去程速度为 VPS 下载方向。测速延迟沿用上游 TLS 延迟显示口径。</p>'+
    '<p class="note">IPv6 单线程仅保留上游支持的深圳移动；广东电信、联通没有对应 IPv6 单线程测速端点。未测项不作为失败或通过。</p>'
  const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>TcpQuality · 广东三网与国际互联</title><style>'+
    ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:22px;background:#11121b;color:#aaa79b;font:600 17px/1.65 system-ui,-apple-system,"Microsoft YaHei","Noto Sans CJK SC",sans-serif}main{max-width:1060px;margin:auto}.tabs{display:flex;justify-content:center;flex-wrap:wrap;gap:8px;margin-bottom:16px}.tabs a{font-size:13px;border:1px solid #4a505b;color:#8bc8bb;background:#191b24;border-radius:5px;padding:4px 16px;text-decoration:none}.tabs a:hover{background:#293238}article{background:#1e1f29;padding:24px 42px;overflow:hidden}header{text-align:center;border-bottom:2px dotted #77736d;padding-bottom:15px;margin-bottom:15px}h1{font-size:24px;margin:0;color:#75c1b3}h2{font-size:20px;margin:16px 0 10px;color:#78c7b8;text-align:center}h3{font-size:17px;color:#75c1b3;margin:12px 0;text-align:center}.meta{font-size:15px;color:#aaa79b}.meta a,a{color:#83c8bb}.table-wrap{overflow-x:auto;margin:8px 0 23px}table{border-collapse:collapse;width:100%;min-width:720px;table-layout:auto}th,td{text-align:center;padding:3px 8px;white-space:nowrap;font-variant-numeric:tabular-nums}th{color:#7fc4b7;font-size:16px}td:first-child,.node{color:#76bfb2}.good{color:#91d28b}.warn{color:#e2c77d}.bad{color:#e16b7b}.muted{color:#8b8991}.missing{text-align:center;font-size:15px}.config{display:flex;justify-content:center;flex-wrap:wrap;gap:10px 54px;margin:20px 0;padding:14px 0;border-top:2px dotted #77736d;border-bottom:2px dotted #77736d}.config b{color:#75c1b3}.note{margin:8px 0;color:#aaa79b;font-size:15px}.section{padding-top:12px;border-top:2px dotted #77736d}footer{text-align:center;font-size:15px;padding-top:12px;color:#a5a299}details{margin-top:12px;font-size:13px;color:#a5a299}pre{white-space:pre;overflow-x:auto;font:12px/1.4 monospace}summary{cursor:pointer}@media(max-width:700px){body{padding:6px;font-size:14px}article{padding:16px 12px}h1{font-size:20px}h2{font-size:17px}.table-wrap table{min-width:610px}.meta,.note{font-size:12px}th,td{font-size:13px}}'+
    '</style></head><body><main><nav class="tabs"><a href="#speed">单线程测速</a><a href="#domestic">广东三网 IPv4 / IPv6</a><a href="#international">国际互联</a></nav>'+
    '<article><header><h1>TcpQuality--最贴近你上网的综合体验</h1><div class="meta">'+esc(serverName)+' · CF 自主存储'+backupLink+'</div></header>'+
    '<section id="speed"><h2>广东三网 · IPv4 单线程测速</h2>'+table+
    (!parsed.groups.some(g=>g.heading==='IPv6')?absent('IPv6 单线程：未采集到测速结果。'):'')+
    (!parsed.groups.some(g=>g.heading==='国际方向')?absent('国际方向 Apple CDN：未采集到测速结果。'):'')+
    '<div class="config"><span>拥塞控制 <b>'+esc(config?.cc||'未采集')+'</b></span><span>排队算法 <b>'+esc(config?.qdisc||'未采集')+'</b></span></div>'+speedNote+'</section>'+
    '<section id="domestic" class="section"><h2>广东三网 TCP 质量</h2>'+qTables+'</section>'+
    '<section id="international" class="section"><h2>国际互联</h2>'+
    (webRows.length?renderTable(['服务','地址族','类别','状态','延迟','重传'],webRows,intlClass):absent('常用网站 / CDN：未采集到国际互联结果。'))+
    (tcpRows.length?'<h3>国际节点 TCP 互联测试</h3>'+renderTable(['区域','节点','地址族','方向','状态','延迟','重传'],tcpRows,intlClass):absent('国际节点 TCP：未采集到结果。'))+'</section>'+
    (parsed.version!==2?'<p class="note">旧版报告仅包含 IPv4 单线程测速；升级并重新测试后才会出现新增项目。</p>':'')+
    '<footer>报告时间：'+esc(date)+' (北京时间)</footer></article>'+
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
