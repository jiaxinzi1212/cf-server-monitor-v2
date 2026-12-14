import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  normalizeLocalReport, externalReportUrl, localReportPath,
  localReportResponse, readReportJson, ensureReportTextColumn,
  MAX_REPORT_BYTES, MAX_REQUEST_BYTES
} from '../src/utils/nq-local-report.js'

const lite = 'IP质量体检报告(Lite)：190.123.*.*\n使用地：[MX]\n六、邮局连通性及黑名单检测\n黑名单 0'
const full = 'IP QUALITY CHECK REPORT\nCountry: MY\nDNS BLACKLIST\nBlacklisted: 0'

test('full and Lite reports remain valid without an external URL', () => {
  assert.equal(normalizeLocalReport(lite), lite)
  assert.equal(normalizeLocalReport(full), full)
  assert.equal(normalizeLocalReport('download failed'), '')
  assert.equal(normalizeLocalReport('IP质量体检报告\nincomplete'), '')
  assert.equal(normalizeLocalReport(lite + 'x'.repeat(MAX_REPORT_BYTES)), '')
  assert.equal(normalizeLocalReport('\x1b[32m' + lite + '\x1b[0m'), lite)
})

test('old report URLs remain accepted; unrelated or unsafe URLs are rejected', () => {
  assert.equal(externalReportUrl('https://nodequality.com/r/abc'), 'https://nodequality.com/r/abc')
  assert.equal(externalReportUrl('https://Report.Check.Place/ip/abc.svg'), 'https://Report.Check.Place/ip/abc.svg')
  assert.equal(externalReportUrl('https://nodequality.com.evil.test/r/abc'), '')
  assert.equal(externalReportUrl('javascript:alert(1)'), '')
  assert.equal(externalReportUrl('local:ipquality'), '')
  assert.equal(localReportPath('a&b'), '/api/nq-open?id=a%26b')
})

test('local reports escape untrusted text and identify Lite mode', async () => {
  const response = localReportResponse({report_text: lite + '\n<script>alert(1)</script>', tested_at: 1797200000000}, '<img src=x onerror=alert(1)>')
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.match(html, /IPQuality Lite/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img/)
  assert.doesNotMatch(html, /<script>|<img /)
  assert.match(response.headers.get('Content-Security-Policy'), /default-src 'none'/)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
})

test('report POST rejects oversized and invalid JSON', async () => {
  const req = body => new Request('https://example.invalid/api/nq-report', {method:'POST', body})
  assert.deepEqual(await readReportJson(req(JSON.stringify({report_text:lite}))), {report_text:lite})
  await assert.rejects(readReportJson(req('x'.repeat(MAX_REQUEST_BYTES+1))), RangeError)
  await assert.rejects(readReportJson(req('{')), SyntaxError)
})

test('additive schema migration does not alter existing rows', async () => {
  let hasColumn = false
  let alterations = 0
  const db = {prepare(sql) {
    return {
      async all() {
        assert.match(sql, /PRAGMA table_info/)
        return {results: [{name:'report_url'}, ...(hasColumn ? [{name:'report_text'}] : [])]}
      },
      async run() {
        assert.match(sql, /ALTER TABLE nodequality_reports ADD COLUMN report_text TEXT/)
        hasColumn = true
        alterations++
      }
    }
  }}
  await ensureReportTextColumn(db)
  await ensureReportTextColumn(db)
  assert.equal(alterations, 1)
})

for (const name of ['nq-ip-install.sh', 'nq-lite-install.sh']) {
  test(name + ': installer and embedded runner parse, with safe in-place upgrade', () => {
    const installer = readFileSync(new URL('../public/' + name, import.meta.url), 'utf8')
    const runner = installer.split("<<'RUNNER_EOF'\n")[1]?.split('\nRUNNER_EOF\n')[0]
    assert.ok(runner)
    for (const code of [installer, runner]) {
      const result = spawnSync('bash', ['-n'], {input:code, encoding:'utf8'})
      assert.equal(result.status, 0, result.stderr || 'bash syntax check failed')
    }
    assert.match(installer, /--runner-only/)
    assert.match(installer, /mv -f "\$RUNNER_TMP" "\$RUNNER"/)
    assert.match(runner, /-o "\$LOCAL_REPORT"/)
    assert.match(runner, /--rawfile report_text "\$LOCAL_REPORT"/)
    assert.match(runner, /jq -e '\.success == true/)
    assert.match(runner, /last-scheduled-success/)
  })
}
