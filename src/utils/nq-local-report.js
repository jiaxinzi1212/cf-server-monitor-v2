// IPQuality local reports. Only plain text is accepted; never embed agent HTML.
export const LOCAL_IP_REPORT = 'local:ipquality'
export const MAX_REPORT_BYTES = 32 * 1024
export const MAX_REQUEST_BYTES = 96 * 1024

export function normalizeLocalReport(value) {
  if (typeof value !== 'string') return ''
  if (new TextEncoder().encode(value).length > MAX_REPORT_BYTES) return ''
  const text = value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trim()
  // A Lite report is valid, but a download error or incomplete terminal output is not.
  if (!/(?:IP质量体检报告|IP QUALITY CHECK REPORT)/i.test(text)) return ''
  if (!/(?:黑名单检测|BLACKLIST)/i.test(text)) return ''
  return text
}

export function localReportPath(serverId) {
  return '/api/nq-open?id=' + encodeURIComponent(String(serverId))
}

export function externalReportUrl(value) {
  if (typeof value !== 'string') return ''
  const url = value.trim()
  if (!/^https:\/\/(?:www\.)?nodequality\.com\/r\/[A-Za-z0-9_-]+\/?$/i.test(url) &&
      !/^https:\/\/report\.check\.place\/ip\/[A-Za-z0-9_-]+\.svg\/?$/i.test(url)) return ''
  return url.replace(/\/$/, '')
}

export async function readReportJson(request) {
  const declared = Number(request.headers.get('Content-Length') || 0)
  if (declared > MAX_REQUEST_BYTES) throw new RangeError('Report request too large')
  if (!request.body) throw new SyntaxError('Empty body')
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_REQUEST_BYTES) {
        await reader.cancel()
        throw new RangeError('Report request too large')
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(text)
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char])
}

// Display only: stored reports, API payloads and collection scripts stay unchanged.
const SERVICE_NAMES = new Set(['tiktok', 'disney+', 'netflix', 'youtube', 'amazonpv', 'reddit', 'chatgpt', 'igaudio', 'meta', 'spotify'])

function statusClass(value, context = '') {
  const text = String(value).trim()
  if (/^(?:否|家宽|原生(?:IP)?|解锁|unlocked|no|residential|native|极低风险|低风险)$/i.test(text)) return 'good'
  if (/^(?:是|高风险|极高风险|屏蔽|封锁|失败|未解锁|blocked|failed|yes)$/i.test(text)) return 'bad'
  if (/^(?:中风险|受约束|仅IPv4|仅IPv6|阻断|不可达|restricted|limited)$/i.test(text)) return 'warn'
  if (/^(?:无|N\/A|null|unknown|—|\[\])$/i.test(text)) return 'muted'
  return ''
}

function colored(value, context = '') {
  const raw = String(value)
  // Match complete tokens only: e.g. "未解锁" must not become a green "解锁".
  const re = /(?<![\p{L}\p{N}])(?:极高风险|极低风险|高风险|中风险|低风险|未解锁|仅IPv[46]|受约束|不可达|解锁|屏蔽|封锁|失败|阻断|原生IP|原生|家宽|unlocked|restricted|blocked|failed|residential|native|unknown|N\/A|null|yes|no|是|否|无)(?![\p{L}\p{N}])/giu
  let result = ''
  let start = 0
  for (const match of raw.matchAll(re)) {
    result += escapeHtml(raw.slice(start, match.index))
    const color = statusClass(match[0], context)
    result += color ? '<span class="' + color + '">' + escapeHtml(match[0]) + '</span>' : escapeHtml(match[0])
    start = match.index + match[0].length
  }
  return result + escapeHtml(raw.slice(start))
}

function serviceCell(part) {
  const match = part.trim().match(/^([A-Za-z][A-Za-z0-9+_-]*)\s+(.+)$/)
  if (!match || !SERVICE_NAMES.has(match[1].toLowerCase())) return null
  const rest = match[2].trim()
  const region = rest.match(/\[[^\]\r\n]*\]/)
  if (region) return {
    name: match[1], state: rest.slice(0, region.index).trim(),
    region: region[0], type: rest.slice(region.index + region[0].length).trim()
  }
  return {name: match[1], state: rest, region: '', type: ''}
}

function mediaPairs(lines) {
  // Optimized IPQuality: service status [region] type | service ...
  const paired = lines.map(line => line.split('|').map(serviceCell))
  if (paired.length && paired.every(row => row.length === 2 && row.every(Boolean))) {
    const names = paired.flat().map(cell => cell.name.toLowerCase())
    return new Set(names).size === names.length ? paired : null
  }
  // Official IPQuality: four horizontal rows. Only transpose when each column
  // can be matched exactly; never shift later services into a missing column.
  const header = lines[0]?.match(/^(?:服务商|服务提供商|Service(?:s| provider)?)\s*[:：]\s*(.+)$/i)
  if (!header || lines.length !== 4) return null
  const names = header[1].trim().split(/\s+/)
  if (!names.length || names.some(name => !SERVICE_NAMES.has(name.toLowerCase())) ||
      new Set(names.map(name => name.toLowerCase())).size !== names.length) return null
  const labels = [/^(?:状态|Status)\s*[:：]/i, /^(?:地区|Region)\s*[:：]/i, /^(?:方式|Type|Method)\s*[:：]/i]
  const rows = labels.map((label, i) => {
    if (!label.test(lines[i+1])) return []
    return lines[i+1].replace(label, '').trim().split(/\s+/)
  })
  if (rows.some(row => row.length !== names.length)) return null
  if (rows[1].some(region => !/^\[[^\]]*\]$/.test(region))) return null
  const cells = names.map((name, i) => ({name, state: rows[0][i], region: rows[1][i], type: rows[2][i]}))
  const half = Math.ceil(cells.length / 2)
  return cells.slice(0, half).map((cell, i) => [cell, cells[half+i]].filter(Boolean))
}

function mediaTable(pairs) {
  return '<div class="media-grid">' + pairs.map(pair =>
    '<div class="media-pair">' + pair.map(({name, state, region, type}) => {
      const stateColor = statusClass(state)
      return '<div class="service"><b>' + escapeHtml(name) + '</b>' +
        '<span class="' + stateColor + '">' + escapeHtml(state || '—') + '</span>' +
        '<span class="region' + (region === '[]' || !region ? ' muted' : '') + '">' + escapeHtml(region || '—') + '</span>' +
        '<span class="method ' + statusClass(type) + '">' + escapeHtml(type || '—') + '</span></div>'
    }).join('') + '</div>'
  ).join('') + '</div>'
}

function reportSections(text) {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim())
  const sections = []
  let current = null
  for (const line of lines) {
    const label = line.trim()
    if (/^(?:[一二三四五六七八九十]+、|\d+[.、]\s*)/.test(label)) {
      current = {heading: label, lines: []}
      sections.push(current)
    } else if (current && !/^[#=]{8,}$/.test(label) &&
      !/^(?:今日IP检测量|Today's IP|Total IP)/i.test(label)) {
      current.lines.push(line)
    }
  }
  return sections
}

function renderCompactReport(text) {
  const sections = reportSections(text)
  if (!sections.length) return '<pre class="data">' + colored(text.replace(/\n{2,}/g, '\n')) + '</pre>'
  return sections.map(section => {
    const pairs = /^(?:五、|5[.、])/.test(section.heading) ? mediaPairs(section.lines.map(line => line.trim())) : null
    const content = pairs ? mediaTable(pairs) : '<pre class="data">' + section.lines.map(line => colored(line)).join('\n') + '</pre>'
    return '<section><h2>' + escapeHtml(section.heading) + '</h2>' + content + '</section>'
  }).join('')
}

export function localReportResponse(report, serverName) {
  const text = normalizeLocalReport(report.report_text)
  if (!text) return new Response('Report unavailable', { status: 404, headers: { 'Cache-Control': 'no-store' } })
  const lite = /(?:IP质量体检报告|IP QUALITY CHECK REPORT)\s*\(Lite\)/i.test(text)
  const title = lite ? 'IPQuality Lite · 本地报告' : 'IPQuality · 本地报告'
  const ip = text.match(/(?:IP质量体检报告|IP QUALITY CHECK REPORT)\s*(?:\(Lite\))?\s*[:：]\s*([^\r\n]+)/i)?.[1]?.trim() || ''
  const originalTime = text.split('\n').find(line => /(?:报告时间|Report time)\s*[:：]/i.test(line))?.trim() || ''
  const time = new Date(Number(report.tested_at))
  const updated = Number.isFinite(time.getTime())
    ? new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'}).format(time)
    : '未知'
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>' +
    '<style>' +
    ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:20px;background:#0d1117;color:#d1d5db;font:13px/1.45 system-ui,sans-serif}' +
    'main{max-width:900px;margin:auto}.terminal{background:#111820;border:1px solid #303b48;border-radius:9px;padding:17px 20px}' +
    'header{border-bottom:1px solid #303b48;padding:0 0 10px;margin-bottom:10px}h1{font-size:19px;margin:0 0 4px;color:#f0f6fc;font-weight:650}' +
    '.meta{font-size:12px;color:#98a6b7;line-height:1.6}.notice{color:#f0c674;font-size:12px;margin-top:4px}.ip{color:#79c0ff;font-weight:600}' +
    'section{margin:0 0 8px}h2{font:600 13px/1.4 system-ui,sans-serif;color:#79c0ff;margin:0 0 4px;padding:5px 0;border-bottom:1px solid #263442}' +
    'pre,.media-grid{font:13px/1.42 ui-monospace,SFMono-Regular,Consolas,"Cascadia Mono","Noto Sans Mono CJK SC",monospace}' +
    'pre{white-space:pre;overflow-x:auto;margin:0;tab-size:4;padding:0 0 2px}.data{color:#d1d5db}' +
    '.good{color:#7ee787}.bad{color:#ff7b72}.warn{color:#e3b341}.muted{color:#8b949e}.region{color:#79c0ff}.region.muted{color:#8b949e}' +
    '.media-grid{display:grid;gap:0}.media-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;border-bottom:1px solid #202b36}' +
    '.media-pair:last-child{border-bottom:0}.service{display:grid;grid-template-columns:minmax(74px,1.35fr) minmax(48px,1fr) minmax(42px,.8fr) minmax(46px,1fr);gap:6px;align-items:baseline;padding:3px 0}.service b{color:#e6edf3;font-weight:600}.service span{overflow-wrap:anywhere}.method{font-size:12px}' +
    'details{margin-top:10px;border-top:1px solid #303b48;padding-top:8px}summary{color:#8b949e;cursor:pointer;font-size:12px}details pre{margin-top:6px;color:#b1bac4}' +
    '@media(max-width:640px){body{padding:8px}.terminal{padding:11px}.media-pair{grid-template-columns:1fr;gap:0;border:0}.service{border-bottom:1px solid #202b36}pre,.media-grid{font-size:12px}h1{font-size:17px}}' +
    '</style></head><body><main><article class="terminal"><header><h1>' + escapeHtml(title) +
    (ip ? ' <span class="ip">· ' + escapeHtml(ip) + '</span>' : '') + '</h1><div class="meta">' +
    escapeHtml(serverName) + ' · ' + escapeHtml(updated) + ' (北京时间) · CF 自主存储</div>' +
    (originalTime ? '<div class="meta">' + escapeHtml(originalTime) + '</div>' : '') +
    (lite ? '<div class="notice">Lite 模式：部分数据源不可用，仅展示实际检测结果。</div>' : '') +
    '</header>' + renderCompactReport(text) +
    '<details><summary>查看完整原始报告</summary><pre>' + escapeHtml(text) + '</pre></details></article></main></body></html>'
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  } })
}

export async function ensureReportTextColumn(db) {
  const columns = async () => (await db.prepare('PRAGMA table_info(nodequality_reports)').all()).results || []
  if ((await columns()).some(column => column.name === 'report_text')) return
  try {
    await db.prepare('ALTER TABLE nodequality_reports ADD COLUMN report_text TEXT').run()
  } catch (error) {
    // Other Worker isolates may have completed the same additive migration.
    if (!(await columns()).some(column => column.name === 'report_text')) throw error
  }
}
