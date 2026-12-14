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


test('compact local report converts legacy media matrix without inventing services', async () => {
  const legacy = [
    'IP质量体检报告(Lite)：190.123.*.*',
    '报告时间：2026-12-14 11:21:16 CST  脚本版本：v2026-12-12',
    '一、基础信息（IPinfo 数据库）', '', 'IP类型：    原生IP', '',
    '二、IP类型属性', '使用类型：     家宽        家宽',
    '三、风险评分', 'DB-IP：     |低风险',
    '四、风险因子', '代理：    否      是      无',
    '五、流媒体及AI服务解锁检测',
    '服务商：  TikTok   Disney+  Netflix Youtube  AmazonPV Reddit ChatGPT',
    '状态：     解锁     解锁     解锁     解锁     解锁    受约束    解锁',
    '地区：     [MX]     [MX]     []       [MX]     [MX]     [MX]    [MX]',
    '方式：     原生     原生     原生     原生     原生     原生    原生',
    '六、邮局连通性及黑名单检测',
    '本地25端口出站：阻断', 'IP地址黑名单数据库： 有效 423 正常 415 已标记 8 黑名单 0'
  ].join('\n')
  const html = await localReportResponse({report_text:legacy,tested_at:1797218645000}, '墨西哥-家宽').text()
  const compact = html.split('<details>')[0]
  assert.equal((compact.match(/<h2>/g) || []).length, 6)
  assert.equal((compact.match(/<div class="service">/g) || []).length, 7)
  assert.equal((compact.match(/<div class="media-pair">/g) || []).length, 4)
  assert.match(compact, /<b>Netflix<\/b><span class="good">解锁<\/span><span class="region muted">\[\]<\/span>/)
  assert.match(compact, /<b>Reddit<\/b><span class="warn">受约束<\/span>/)
  assert.match(compact, /<span class="good">家宽<\/span>/)
  assert.doesNotMatch(compact, /<b>(?:IGAudio|Meta|Spotify)<\/b>/)
  assert.match(compact, /Lite 模式：部分数据源不可用/)
  assert.match(compact, /北京时间/)
  assert.match(html, /查看完整原始报告/)
})

test('optimized IPQuality report keeps the five paired rows and actual states', async () => {
  const optimized = [
    'IP质量体检报告：219.62.*.*',
    '一、基础信息（Maxmind 数据库）','组织： SoftBank Corp.',
    '五、流媒体及AI服务解锁检测',
    'TikTok     解锁    [JP]    原生    |   ChatGPT    解锁    [JP]    原生',
    'Disney+    解锁    [JP]    原生    |   Reddit     失败',
    'Netflix    解锁    [JP]    原生    |   IGAudio    解锁    [JP]    原生',
    'Youtube    解锁    [JP]    原生    |   Meta       屏蔽',
    'AmazonPV   仅IPv4                   |   Spotify    解锁    [JP]    原生',
    '六、邮局连通性及黑名单检测','黑名单 0'
  ].join('\n')
  const html = await localReportResponse({report_text:optimized,tested_at:1797218645000}, '日本-家宽').text()
  const compact = html.split('<details>')[0]
  assert.equal((compact.match(/<div class="media-pair">/g) || []).length, 5)
  assert.equal((compact.match(/<div class="service">/g) || []).length, 10)
  assert.match(compact, /<b>Reddit<\/b><span class="bad">失败<\/span><span class="region muted"><\/span>/)
  assert.match(compact, /<b>Meta<\/b><span class="bad">屏蔽<\/span>/)
  assert.match(compact, /<b>AmazonPV<\/b><span class="muted">仅IPv4<\/span>/)
})

test('ambiguous legacy columns retain original text rather than assign the wrong region', async () => {
  const text = [
    'IP质量体检报告：190.123.*.*','五、流媒体及AI服务解锁检测',
    '服务商： TikTok Netflix Youtube','状态： 解锁 解锁 解锁',
    '地区： [MX]     [US]','方式： 原生 原生 原生',
    '六、邮局连通性及黑名单检测','黑名单 0'
  ].join('\n')
  const html = await localReportResponse({report_text:text,tested_at:1797218645000}, 'test').text()
  const compact = html.split('<details>')[0]
  assert.doesNotMatch(compact, /<div class="service">/)
  assert.match(compact.replace(/<[^>]*>/g, ''), /地区： \[MX\]     \[US\]/)
})


test('classic terminal keeps original banners, data columns, colored risk scale and footer', async () => {
  const text = [
    '########################################################################',
    '                       IP质量体检报告：219.62.*.*',
    '                  https://github.com/mihomoQ/IPQuality',
    '报告时间：2026-12-08 09:00:36 CST  脚本版本：v2026-12-08',
    '########################################################################',
    '一、基础信息（Maxmind 数据库）',
    '自治系统号：            AS17676',
    '组织：                  SoftBank Corp.',
    'IP类型：                 原生IP',
    '二、IP类型属性',
    '数据库：      IPinfo    ipregistry    ipapi',
    '使用类型：     家宽        家宽        家宽',
    '三、风险评分',
    '风险等级：      极低         低       中等       高         极高',
    'Scamalytics：    3|低风险',
    '四、风险因子',
    '库： IPinfo ipapi IPWHOIS',
    '地区：    [JP]    [JP]    [JP]',
    '代理：     否      是      无',
    '五、流媒体及AI服务解锁检测',
    'TikTok     解锁    [JP]    原生    |   ChatGPT    解锁    [JP]    原生',
    '六、邮局连通性及黑名单检测',
    '本地25端口出站：阻断',
    '通信：远端25端口不可达',
    'IP地址黑名单数据库：  有效 423   正常 419   已标记 4   黑名单 0',
    '========================================================================',
    '今日IP检测量：451；总检测量：2702895。感谢使用xy系列脚本！'
  ].join('\n\n')
  const html = await localReportResponse({report_text:text,tested_at:1797218645000}, 'test').text()
  const compact = html.split('<details>')[0]
  assert.match(compact, /background:#1e1e1e/)
  assert.match(compact, /class="terminal-line report-banner">IP质量体检报告： <span class="ip">219\.62\.\*\.\*<\/span>/)
  assert.match(compact, /class="terminal-line report-meta">https:\/\/github\.com\/mihomoQ\/IPQuality/)
  assert.match(compact, /class="field">自治系统号：<\/span><span class="base-value"> {12}AS17676/)
  assert.match(compact, /class="risk-scale"/)
  assert.equal((compact.match(/class="risk-level risk-[0-4]"/g) || []).length, 5)
  assert.match(compact, /3\|<span class="good">低风险<\/span>/)
  assert.match(compact, /<span class="good">否<\/span> {6}<span class="bad">是<\/span> {6}<span class="muted">无<\/span>/)
  assert.match(compact, /class="bad">远端25端口不可达<\/span>/)
  assert.match(compact, /class="warn">已标记 <b>4<\/b>/)
  assert.match(compact, /class="terminal-line report-footer">今日IP检测量：451/)
  assert.equal((compact.match(/class="terminal-line divider-line"/g) || []).length, 3)
})

test('each stored report retains its own banner and section order', async () => {
  const first = 'IP质量体检报告：190.123.*.*\n一、基础信息\n城市：MX\n六、邮局连通性及黑名单检测\n黑名单 0\n========================================================================'
  const second = '########################################################################\nIP质量体检报告：2400:2411:b9c2:*:*:*:*:*\n一、基础信息\n城市：JP\n六、邮局连通性及黑名单检测\n黑名单 0'
  const html = await localReportResponse({report_text:first+'\n'+second,tested_at:1797218645000}, 'dual').text()
  const compact = html.split('<details>')[0]
  assert.equal((compact.match(/class="terminal-line report-banner"/g) || []).length, 2)
  assert.ok(compact.indexOf('190.123.*.*') < compact.indexOf('2400:2411:b9c2'))
  assert.equal((compact.match(/<h2>/g) || []).length, 4)
})
