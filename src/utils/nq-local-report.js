// IPQuality local reports. Only plain text is accepted; never embed agent HTML.
export const LOCAL_IP_REPORT = 'local:ipquality'
export const MAX_REPORT_BYTES = 32 * 1024
export const LOCAL_NQ_REPORT = 'local:nodequality'
export const MAX_FULL_REPORT_BYTES = 192 * 1024
export const MAX_REQUEST_BYTES = 1024 * 1024

const FULL_REPORT_HEADER = 'NodeQuality 本地综合报告'
const FULL_SECTIONS = [
  ['HEADER', '基础信息'],
  ['HARDWARE', '硬件性能'],
  ['IP', 'IP 质量'],
  ['NETWORK', '网络质量（低流量模式）'],
  ['ROUTE', '回程路由']
]

function stripReportControls(value) {
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trim()
}

function validIPText(text) {
  return /(?:IP质量体检报告|IP QUALITY CHECK REPORT)/i.test(text) &&
    /(?:黑名单检测|BLACKLIST)/i.test(text)
}

function fullSections(text) {
  if (!text.startsWith(FULL_REPORT_HEADER + '\n')) return null
  const parts = text.split(/^=== CFSM NQ: ([A-Z]+) ===$/m)
  if (parts.length !== 13 || parts[0].trim() !== FULL_REPORT_HEADER ||
      parts[11] !== 'END' || parts[12].trim()) return null
  const sections = []
  for (let i = 0; i < FULL_SECTIONS.length; i++) {
    const [key, label] = FULL_SECTIONS[i]
    const content = parts[i * 2 + 2].trim()
    if (parts[i * 2 + 1] !== key || !content) return null
    sections.push({key, label, content})
  }
  // Do not accept an all-error or truncated output as a successful quality report.
  if (!validIPText(sections[2].content)) return null
  return sections
}

export function normalizeLocalReport(value) {
  if (typeof value !== 'string') return ''
  const size = new TextEncoder().encode(value).length
  if (size > MAX_FULL_REPORT_BYTES) return ''
  const text = stripReportControls(value)
  if (text.startsWith(FULL_REPORT_HEADER + '\n')) return fullSections(text) ? text : ''
  return size <= MAX_REPORT_BYTES && validIPText(text) ? text : ''
}

export function selectReportStorage(body) {
  const reportText = normalizeLocalReport(body?.report_text)
  const externalUrl = externalReportUrl(body?.report_url || body?.url)
  const localMarker = reportText.startsWith(FULL_REPORT_HEADER + '\n') ? LOCAL_NQ_REPORT : LOCAL_IP_REPORT
  return {
    reportText,
    // Keep the existing column as the backup URL where available. A non-null
    // report_text takes priority at read time; old URL-only rows are unchanged.
    reportUrl: externalUrl || (reportText ? localMarker : ''),
    mode: reportText ? 'local' : 'external'
  }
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
  if (/^(?:中风险|受约束|阻断|不可达|restricted|limited)$/i.test(text)) return 'warn'
  if (/^(?:无|仅IPv4|仅IPv6|N\/A|null|unknown|—|\[\])$/i.test(text)) return 'muted'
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
        '<span class="' + stateColor + '">' + escapeHtml(state || '') + '</span>' +
        '<span class="region' + (region === '[]' || !region ? ' muted' : '') + '">' + escapeHtml(region || '') + '</span>' +
        '<span class="method ' + statusClass(type) + '">' + escapeHtml(type || '') + '</span></div>'
    }).join('') + '</div>'
  ).join('') + '</div>'
}

// Reconstruct the classic IPQuality ANSI palette from stored plain text.
function renderRiskLegend(value) {
  const tokens = value.trim().split(/\s+/)
  if (tokens.join(' ') !== '极低 低 中等 高 极高') return escapeHtml(value)
  return ' <span class="risk-scale">' + tokens.map((token, i) =>
    '<span class="risk-level risk-' + i + '">' + escapeHtml(token) + '</span>'
  ).join('') + '</span>'
}

function renderBlacklist(value) {
  return escapeHtml(value).replace(/(有效|正常|已标记|黑名单)(\s*)(\d+)/g, (whole, label, space, count) => {
    const cls = {'有效':'field','正常':'good','已标记':'warn','黑名单':'bad'}[label]
    return '<span class="' + cls + '">' + label + space + '<b>' + count + '</b></span>'
  })
}

function renderLine(line, section = 0) {
  const clean = line.trim()
  if (/^[#=]{8,}$/.test(clean)) return '<div class="terminal-line divider-line">' + escapeHtml(clean) + '</div>'
  if (/^(?:IP质量体检报告|IP QUALITY CHECK REPORT)/i.test(clean)) {
    const title = clean.match(/^(.*?[:：])\s*(.+)$/)
    return '<div class="terminal-line report-banner">' + (title
      ? escapeHtml(title[1]) + ' <span class="ip">' + escapeHtml(title[2]) + '</span>'
      : escapeHtml(clean)) + '</div>'
  }
  if (/^(?:https:\/\/github\.com\/|bash\s|报告时间[:：]|Report time[:：])/i.test(clean)) {
    return '<div class="terminal-line report-meta">' + escapeHtml(clean) + '</div>'
  }
  if (/^(?:今日IP检测量|Today's IP|Total IP)/i.test(clean)) {
    return '<div class="terminal-line report-footer">' + escapeHtml(clean) + '</div>'
  }
  const field = line.match(/^(\s*[^:：]{1,40}[:：])([^\r\n]*)$/)
  if (!field) return '<div class="terminal-line">' + colored(line) + '</div>'
  const label = field[1].trim().replace(/[:：]$/, '')
  const value = field[2]
  let data
  if (section === 3 && label === '风险等级') data = renderRiskLegend(value)
  else if (section === 6 && /黑名单数据库/.test(label)) data = renderBlacklist(value)
  else if (section === 6 && /阻断|不可达|屏蔽|blocked|unreachable/i.test(value)) data = '<span class="bad">' + escapeHtml(value) + '</span>'
  else if (section === 1 && !/^(?:IP类型|IP type)$/i.test(label)) data = '<span class="base-value">' + escapeHtml(value) + '</span>'
  else if (/^(?:数据库|库|Database|DB)$/i.test(label)) data = '<span class="db-name">' + escapeHtml(value) + '</span>'
  else if (label === '地区' && section === 4) data = '<span class="region">' + escapeHtml(value) + '</span>'
  else if (section === 5 && label === '服务商') data = '<span class="db-name">' + escapeHtml(value) + '</span>'
  else data = colored(value)
  // Preserve original whitespace and labels so the fixed-width columns stay aligned.
  return '<div class="terminal-line"><span class="field">' + escapeHtml(field[1]) + '</span>' + data + '</div>'
}

function renderCompactReport(text) {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim())
  const blocks = []
  let current = {heading: '', number: 0, lines: []}
  const flush = () => {
    if (current.heading || current.lines.length) blocks.push(current)
  }
  for (const line of lines) {
    const label = line.trim()
    const heading = label.match(/^(?:([一二三四五六七八九十]+)、|(\d+)[.、]\s*)/)
    if (heading) {
      flush()
      current = {heading: label, number: heading[1] ? '一二三四五六七八九十'.indexOf(heading[1]) + 1 : Number(heading[2]), lines: []}
    } else if (current.heading && (/^[#=]{8,}$/.test(label) || /^(?:IP质量体检报告|IP QUALITY CHECK REPORT)/i.test(label))) {
      // Keep the original report header, footer and any following IPv6 report.
      flush()
      current = {heading: '', number: 0, lines: [line]}
    } else {
      current.lines.push(line)
    }
  }
  flush()
  return blocks.map(block => {
    const pairs = block.number === 5 ? mediaPairs(block.lines.map(line => line.trim())) : null
    const content = pairs ? mediaTable(pairs) : '<div class="data">' +
      block.lines.map(line => renderLine(line, block.number)).join('') + '</div>'
    return block.heading
      ? '<section class="section-' + block.number + '"><h2>' + escapeHtml(block.heading) + '</h2>' + content + '</section>'
      : content
  }).join('')
}

export function localReportResponse(report, serverName) {
  const text = normalizeLocalReport(report.report_text)
  if (!text) return new Response('Report unavailable', { status: 404, headers: { 'Cache-Control': 'no-store' } })
  const lite = /(?:IP质量体检报告|IP QUALITY CHECK REPORT)\s*\(Lite\)/i.test(text)
  const sections = fullSections(text)
  const title = sections ? 'NodeQuality · 本地综合报告' : lite ? 'IPQuality Lite · 本地报告' : 'IPQuality · 本地报告'
  const backupUrl = externalReportUrl(report.report_url)
  const rendered = sections ? sections.map(({key, label, content}) =>
    '<div class="nq-section-title">===== ' + escapeHtml(label) + ' =====</div>' +
    (key === 'IP' ? renderCompactReport(content) : '<div class="data">' + content.split('\n').filter(line => line.trim()).map(line => renderLine(line)).join('') + '</div>')
  ).join('') : renderCompactReport(text)
  const time = new Date(Number(report.tested_at))
  const updated = Number.isFinite(time.getTime())
    ? new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'}).format(time)
    : '未知'
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>' +
    '<style>' +
    ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;padding:12px;background:#151515;color:#e4e4e4;font:14px/1.2 ui-monospace,Consolas,"Cascadia Mono","Noto Sans Mono CJK SC","Microsoft YaHei Mono",monospace}' +
    'main{max-width:790px;margin:0 auto}.page-meta{font:12px/1.5 system-ui,sans-serif;margin:0 0 8px;color:#b0b0b0}.page-meta strong{color:#eee}.notice{color:#d8b750}' +
    '.terminal{background:#1e1e1e;border-radius:5px;padding:18px 22px;overflow-x:auto}.terminal-content{width:max-content;min-width:72ch;max-width:none}' +
    'section,h2,.data,.terminal-line{margin:0;padding:0}h2{font:inherit;color:#f1f1f1;white-space:pre}section{padding:0}.terminal-line{white-space:pre;min-height:1.2em}' +
    '.divider-line{color:#c7c7c7}.report-banner,.report-meta{text-align:center;width:72ch;color:#f1f1f1}.report-banner{font-weight:700}.report-meta{font-size:inherit}.report-footer{color:#d9d9d9;font-style:italic}.ip{color:#42c6cf}' +
    '.field,.db-name{color:#42a5af}.db-name{font-style:italic}.base-value,.region{color:#91ba55}.good{color:#a4cf62}.bad{color:#ff6969}.warn{color:#e8c44c}.muted,.region.muted{color:#999}' +
    '.section-1 .good,.section-2 .good,.section-5 .service .good{color:#fff;background:#4d8c0e}.section-3 .good{border-left:3px solid #589c0b}.section-3 .bad{border-left:3px solid #d21616}.section-3 .warn{border-left:3px solid #b89b00}' +
    '.risk-scale{display:inline-flex;width:48ch;vertical-align:baseline}.risk-level{display:inline-block;flex:1;color:#fff;text-align:center;font-style:italic}.risk-0,.risk-1{background:#508e08}.risk-2{background:#b49a04}.risk-3,.risk-4{background:#c91515}' +
    '.media-grid{width:72ch}.media-pair{display:grid;grid-template-columns:35ch 35ch;gap:2ch;position:relative}.media-pair:has(.service:nth-child(2))::after{content:"|";position:absolute;left:35.5ch;color:#777}.service{display:grid;grid-template-columns:10ch 8ch 7ch 8ch;gap:0;align-items:baseline;min-height:1.2em}.service b{font-weight:400;font-style:italic;color:#42a5af}.service span{text-align:center;white-space:nowrap;width:max-content;min-width:5ch}.service .good,.service .bad,.service .warn,.service .muted:not(.region){padding:0 .5ch}.service .bad{color:white;background:#c91515}.service .warn{color:#fff;background:#a18400}.service .muted:not(.region){background:#505050;color:#e1e1e1}.service .region{background:none}.service span:empty{background:none;padding:0}' +
    '.nq-section-title{color:#42c6cf;font-weight:700;margin:10px 0 3px;white-space:pre}.page-meta a{color:#42c6cf}details{margin:8px 0;color:#aaa;font:12px/1.4 system-ui,sans-serif}summary{cursor:pointer}details pre{font:13px/1.25 ui-monospace,Consolas,monospace;white-space:pre;overflow-x:auto;background:#1e1e1e;padding:10px;color:#ddd}' +
    '@media(max-width:640px){body{padding:6px}.terminal{padding:12px;font-size:12px}.page-meta{font-size:11px}}' +
    'body.nq-full-page{background:#11121b;padding:22px}.nq-full-page main{max-width:1060px}.nq-full-page .page-meta{text-align:center;background:#1e1f29;padding:20px 24px 14px;margin:0;border-bottom:2px dotted #77736d;font:600 15px/1.5 system-ui,sans-serif;color:#aaa79b}.nq-full-page .page-meta strong{display:block;color:#75c1b3;font-size:23px;margin-bottom:5px}.nq-full-page .notice{color:#aaa79b;font-size:12px}.nq-full-page .terminal{background:#1e1f29;border-radius:0;padding:18px 32px 28px;font-size:16px;line-height:1.45}.nq-full-page .terminal-content{margin:0 auto;min-width:72ch}.nq-full-page .terminal-line{min-height:1.45em}.nq-full-page .nq-section-title{margin:20px 0 12px;text-align:center;color:#75c1b3;border-top:1px dotted #77736d;padding-top:12px}.nq-full-page .good{color:#91d28b}.nq-full-page .warn{color:#e2c77d}.nq-full-page .bad{color:#e16b7b}.nq-full-page details pre{background:#1e1f29}.nq-full-page .section-1 .good,.nq-full-page .section-2 .good,.nq-full-page .section-5 .service .good,.nq-full-page .service .bad,.nq-full-page .service .warn{color:#fff}@media(max-width:640px){body.nq-full-page{padding:6px}.nq-full-page .terminal{padding:12px;font-size:12px}.nq-full-page .page-meta{padding:12px;font-size:12px}.nq-full-page .page-meta strong{font-size:18px}}' +
    '</style></head><body' + (sections ? ' class="nq-full-page"' : '') + '><main><div class="page-meta"><strong>' + escapeHtml(title) + '</strong> · ' +
    escapeHtml(serverName) + ' · ' + escapeHtml(updated) + ' (北京时间) · CF 自主存储' +
    (lite ? '<div class="notice">Lite 模式：部分数据源不可用，仅展示实际检测结果。</div>' : '') +
    (sections ? '<div class="notice">各分区显示实际采集输出；缺项或测试失败不视为通过。</div>' : '') +
    (backupUrl ? ' · <a href="' + escapeHtml(backupUrl) + '" target="_blank" rel="noopener noreferrer">原版报告 / 第三方备用</a>' : '') +
    '</div><article class="terminal"><div class="terminal-content">' + rendered + '</div></article>' +
    '<details><summary>查看完整原始报告</summary><pre>' + escapeHtml(text) + '</pre></details></main></body></html>'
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
