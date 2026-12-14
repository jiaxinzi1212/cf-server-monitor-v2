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

export function localReportResponse(report, serverName) {
  const text = normalizeLocalReport(report.report_text)
  if (!text) return new Response('Report unavailable', { status: 404, headers: { 'Cache-Control': 'no-store' } })
  const title = /(?:IP质量体检报告|IP QUALITY CHECK REPORT)\s*\(Lite\)/i.test(text)
    ? 'IPQuality Lite · 本地报告（部分数据源不可用）'
    : 'IPQuality · 本地报告'
  const time = new Date(Number(report.tested_at)).toISOString()
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>' +
    '<style>body{margin:0;padding:24px;background:#101827;color:#e5e7eb;font:15px/1.6 system-ui,sans-serif}' +
    'main{max-width:1120px;margin:auto}h1{font-size:22px;margin:0 0 8px}p{color:#a6b4ca;margin:4px 0 16px}' +
    'pre{box-sizing:border-box;margin:0;padding:20px;border:1px solid #34445e;border-radius:12px;background:#172337;' +
    'overflow:auto;white-space:pre;font:13px/1.65 ui-monospace,SFMono-Regular,Consolas,"Noto Sans Mono CJK SC",monospace}' +
    '@media(max-width:600px){body{padding:12px}pre{padding:12px}h1{font-size:18px}}</style>' +
    '<main><h1>' + escapeHtml(title) + '</h1><p>' + escapeHtml(serverName) + ' · ' + escapeHtml(time) +
    ' · CF 自主存储</p><pre>' + escapeHtml(text) + '</pre></main></html>'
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
