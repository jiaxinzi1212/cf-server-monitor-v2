import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  normalizeLocalReport, externalReportUrl, localReportPath,
  localReportResponse, readReportJson, ensureReportTextColumn,
  MAX_REPORT_BYTES, MAX_FULL_REPORT_BYTES, MAX_REQUEST_BYTES, selectReportStorage, LOCAL_NQ_REPORT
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


const comprehensive = [
  'NodeQuality 本地综合报告',
  '=== CFSM NQ: HEADER ===', 'NodeQuality test header',
  '=== CFSM NQ: HARDWARE ===', 'CPU: AMD EPYC',
  '=== CFSM NQ: IP ===', lite,
  '=== CFSM NQ: NETWORK ===', 'Speed: 100 Mbps',
  '=== CFSM NQ: ROUTE ===', '[未采集到该分区的输出]',
  '=== CFSM NQ: END ==='
].join('\n')

test('local reports take precedence even when external report URL is available', () => {
  const url = 'https://Report.Check.Place/ip/backup.svg'
  assert.deepEqual(selectReportStorage({report_text:lite,report_url:url}), {reportText:lite, reportUrl:url, mode:'local'})
  assert.deepEqual(selectReportStorage({report_text:'invalid',report_url:url}), {reportText:'',reportUrl:url,mode:'external'})
  assert.deepEqual(selectReportStorage({report_url:url}), {reportText:'',reportUrl:url,mode:'external'})
  assert.equal(selectReportStorage({report_text:comprehensive}).reportUrl, LOCAL_NQ_REPORT)
  assert.equal(normalizeLocalReport(comprehensive), comprehensive)
  assert.equal(normalizeLocalReport(comprehensive.replace('=== CFSM NQ: END ===','')), '')
  assert.equal(normalizeLocalReport(comprehensive.replace(lite,'download failed')), '')
  assert.equal(normalizeLocalReport(comprehensive.replace('CPU: AMD EPYC','x'.repeat(MAX_FULL_REPORT_BYTES))), '')
})

test('full NodeQuality report preserves all five sections and optional safe backup URL', async () => {
  const html = await localReportResponse({
    report_text:comprehensive,report_url:'https://nodequality.com/r/backup',tested_at:1797218645000
  }, 'full VPS').text()
  const compact = html.split('<details>')[0]
  assert.match(compact,/NodeQuality · 本地综合报告/)
  assert.equal((compact.match(/class="nq-section-title"/g)||[]).length,5)
  for (const value of ['AMD EPYC','100 Mbps','190.123.*.*','未采集到该分区的输出']) assert.ok(compact.includes(value),value)
  assert.match(compact,/href="https:\/\/nodequality\.com\/r\/backup"/)
  assert.match(compact,/Lite 模式/)
  const unsafe = await localReportResponse({report_text:comprehensive,report_url:'javascript:alert(1)',tested_at:1797218645000},'test').text()
  assert.doesNotMatch(unsafe,/href="javascript:/)
})

function embeddedRunner(name) {
  const installer = readFileSync(new URL('../public/'+name,import.meta.url),'utf8')
  const runner = installer.split("<<'RUNNER_EOF'\n")[1]?.split('\nRUNNER_EOF\n')[0]
  assert.ok(runner)
  assert.equal(spawnSync('bash',['-n'],{input:installer,encoding:'utf8'}).status,0)
  assert.equal(spawnSync('bash',['-n'],{input:runner,encoding:'utf8'}).status,0)
  assert.match(installer,/--runner-only/)
  assert.match(installer,/mv -f "\$RUNNER_TMP" "\$RUNNER"/)
  return runner
}

const fixtureNq = [
  '#!/usr/bin/env bash',
  'set -e',
  'function upload_result() { echo "https://nodequality.com/r/backup"; }',
  'function main() {',
  '    result_directory="$CFSM_TEST_ROOT/upstream-result"',
  '    mkdir -p "$result_directory"',
  '    printf "Header\\n" > "$result_directory/header_info.log"',
  '    printf "CPU: AMD EPYC\\n" > "$result_directory/hardware_quality.log"',
  '    printf "\\033[32mIP质量体检报告：190.123.*.*\\033[0m\\n六、邮局连通性及黑名单检测\\n黑名单 0\\n" > "$result_directory/ip_quality.log"',
  '    printf "Speed: 100 Mbps\\n" > "$result_directory/net_quality.log"',
  '    upload_result',
  '    rm -rf "$result_directory"',
  '}',
  'main',
  'exit 1'
].join('\n')

const fixtureIp = [
  '#!/usr/bin/env bash',
  'while getopts "4yo:" opt; do case "$opt" in o) OUT="$OPTARG";; esac; done',
  'printf "IP质量体检报告(Lite)：190.123.*.*\\n六、邮局连通性及黑名单检测\\n黑名单 0\\n" > "$OUT"',
  'echo "https://Report.Check.Place/ip/backup.svg"',
  'exit 1'
].join('\n')

const curlMock = [
  '#!/usr/bin/env bash',
  'set -eu',
  'OUT=""; PAYLOAD=""; URL=""',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    -o) OUT="$2"; shift 2;;',
  '    --data-binary) PAYLOAD=$(printf "%s" "$2" | cut -c2-); shift 2;;',
  '    https://*) URL="$1"; shift;;',
  '    *) shift;;',
  '  esac',
  'done',
  'case "$URL" in',
  '  https://run.NodeQuality.com|https://raw.githubusercontent.com/xykt/IPQuality/main/ip.sh) cp "$CFSM_TEST_FIXTURE" "$OUT";;',
  '  https://example.invalid/api/nq-report)',
  '    cp "$PAYLOAD" "$CFSM_TEST_ROOT/payload.json"',
  '    if jq -e ".report_text | type == \\"string\\"" "$PAYLOAD" >/dev/null; then',
  '      printf "%s" \'{"success":true,"report_mode":"local","report_url":"/api/nq-open?id=test"}\' > "$OUT"',
  '    else',
  '      printf "%s" \'{"success":true,"report_mode":"external","report_url":"https://nodequality.com/r/backup"}\' > "$OUT"',
  '    fi;;',
  '  *) echo "unexpected mock URL" >&2; exit 1;;',
  'esac'
].join('\n')

function runMocked(name,fixture,scheduledDay) {
  const root = mkdtempSync(join(tmpdir(),'cfsm-nq-test-'))
  try {
    mkdirSync(join(root,'bin'))
    writeFileSync(join(root,'config.conf'),'SERVER_ID=test\nSECRET=fixture-only\nWORKER_URL=https://example.invalid/update\n')
    writeFileSync(join(root,'fixture.sh'),fixture)
    writeFileSync(join(root,'bin','curl'),curlMock,{mode:0o700})
    if (scheduledDay) writeFileSync(join(root,'bin','date'), '#!/usr/bin/env bash\ncase "$1" in\n  +%d) echo '+scheduledDay+';;\n  +%H) echo 03;;\n  +%Y%m%d) echo 202612'+scheduledDay+';;\n  *) exec /bin/date "$@";;\nesac\n',{mode:0o700})
    let runner = embeddedRunner(name)
    for(const [from,to] of [
      ['/var/log/cfsm-nodequality.log',join(root,'runner.log')],
      ['/tmp/cfsm-nodequality.lock',join(root,'runner.lock')],
      ['/var/lib/cfsm-nodequality',join(root,'state')],
      ['/etc/config/cf-probe/config.conf',join(root,'config.conf')],
      ['/tmp/cfsm-nq-local.XXXXXX',join(root,'nq.XXXXXX')],
      ['/tmp/cfsm-ipquality.XXXXXX',join(root,'ip.XXXXXX')]
    ]) runner=runner.replaceAll(from,to)
    const result=spawnSync('bash',scheduledDay?['-s','--','--scheduled']:['-s'],{
      input:runner,encoding:'utf8',cwd:root,timeout:15000,
      env:{...process.env,HOME:root,PATH:join(root,'bin')+':'+process.env.PATH,CFSM_TEST_ROOT:root,CFSM_TEST_FIXTURE:join(root,'fixture.sh')}
    })
    const log=existsSync(join(root,'runner.log'))?readFileSync(join(root,'runner.log'),'utf8'):''
    assert.equal(result.status,0,result.stderr+'\n'+log)
    assert.equal(existsSync(join(root,'runner.lock')),false)
    if (!existsSync(join(root,'payload.json'))) return {payload:null,log}
    const payload=JSON.parse(readFileSync(join(root,'payload.json'),'utf8'))
    assert.ok(!String(payload.report_text).includes('fixture-only'))
    return {payload,log}
  } finally {rmSync(root,{recursive:true,force:true})}
}

for(const name of ['nq-install.sh','nq-ip-install.sh','nq-lite-install.sh']) {
  test(name + ' prefers real local report when external URL also exists (mocked upstream and POST)', () => {
    const isNq=name==='nq-install.sh'
    const {payload,log}=runMocked(name,isNq?fixtureNq:fixtureIp)
    assert.ok(normalizeLocalReport(payload.report_text))
    assert.equal(selectReportStorage(payload).mode,'local')
    assert.equal(payload.report_url,isNq?'https://nodequality.com/r/backup':'https://Report.Check.Place/ip/backup.svg')
    assert.match(log,/uploaded: \/api\/nq-open\?id=test \(local\)/)
    if(isNq){
      assert.match(payload.report_text,/CPU: AMD EPYC/)
      assert.match(payload.report_text,/Speed: 100 Mbps/)
      assert.match(payload.report_text,/未采集到该分区的输出/)
      assert.doesNotMatch(payload.report_text,/\x1b/)
    }
  })
}

test('full runner falls back safely if upstream capture anchor changes', () => {
  const {payload,log}=runMocked('nq-install.sh',fixtureNq.replace('    upload_result\n','upload_result\n'))
  assert.equal(payload.report_text,undefined)
  assert.equal(payload.report_url,'https://nodequality.com/r/backup')
  assert.match(log,/upstream capture hook unavailable/)
  assert.match(log,/uploaded: https:\/\/nodequality\.com\/r\/backup \(external\)/)
})


test('full NQ is monthly on day 1, IPQuality remains on days 1 and 15', () => {
  const full=readFileSync(new URL('../public/nq-install.sh',import.meta.url),'utf8')
  assert.match(full,/^OnCalendar=\*-\*-01 03:00:00 Asia\/Shanghai$/m)
  assert.doesNotMatch(full,/^OnCalendar=\*-\*-01,15 /m)
  assert.ok(runMocked('nq-install.sh',fixtureNq,'01').payload)
  assert.equal(runMocked('nq-install.sh',fixtureNq,'15').payload,null)
  for (const name of ['nq-ip-install.sh','nq-lite-install.sh']) {
    assert.ok(runMocked(name,fixtureIp,'01').payload)
    assert.ok(runMocked(name,fixtureIp,'15').payload)
    assert.equal(runMocked(name,fixtureIp,'14').payload,null)
  }
})

function simulateMonthlyUpgrade({cron=false,custom=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'cfsm-nq-monthly-'))
  try {
    mkdirSync(join(root,'bin'))
    mkdirSync(join(root,'systemd'))
    mkdirSync(join(root,'backups'))
    writeFileSync(join(root,'config.conf'),'SERVER_ID=test\nSECRET=fixture-only\nWORKER_URL=https://example.invalid/update\n')
    const timer=join(root,'cfsm-nodequality.timer')
    const runner=join(root,'cfsm-nodequality')
    const cronPath=join(root,'cron')
    const initialRunner='#!/bin/bash\n# NodeQuality test started\n'
    const initialTimer='[Unit]\nDescription=Run NodeQuality on the 1st and 15th at 03:00 Asia/Shanghai\n[Timer]\nOnCalendar=*-*-01,15 03:00:00 Asia/Shanghai\nPersistent=true\n'
    const initialCron='# PAUSED */10 * * * * root '+runner+' --scheduled\n'
    writeFileSync(runner,initialRunner,{mode:0o700})
    if(cron)writeFileSync(cronPath,initialCron)
    else writeFileSync(timer,initialTimer)
    writeFileSync(join(root,'bin','id'),'#!/bin/bash\necho 0\n',{mode:0o700})
    writeFileSync(join(root,'bin','systemctl'),[
      '#!/bin/bash',
      'echo "$*" >> "$CFSM_TEST_ROOT/systemctl.log"',
      'case "$*" in',
      '  "show cfsm-nodequality.timer -p FragmentPath --value") echo "$CFSM_TEST_ROOT/cfsm-nodequality.timer";;',
      '  "show cfsm-nodequality.timer -p DropInPaths --value") if [ "$CFSM_TEST_CUSTOM" = 1 ]; then echo custom.conf; fi;;',
      'esac',
      'exit 0'
    ].join('\n'),{mode:0o700})
    let installer=readFileSync(new URL('../public/nq-install.sh',import.meta.url),'utf8')
    for (const [from,to] of [
      ['/usr/local/bin/cfsm-nodequality',runner],
      ['/etc/systemd/system/cfsm-nodequality.timer',timer],
      ['/etc/systemd/system/cfsm-nodequality.service',join(root,'service')],
      ['/etc/cron.d/cfsm-nodequality',cronPath],
      ['/etc/crontabs/root',join(root,'busybox-cron')],
      ['/etc/config/cf-probe/config.conf',join(root,'config.conf')],
      ['/tmp/cfsm-nodequality.lock',join(root,'lock')],
      ['/root/cfsm-nodequality-backups',join(root,'backups')],
      ['/run/systemd/system',join(root,'systemd')]
    ])installer=installer.replaceAll(from,to)
    const result=spawnSync('bash',['-s','--','--monthly-upgrade'],{
      input:installer,encoding:'utf8',cwd:root,timeout:15000,
      env:{...process.env,HOME:root,PATH:join(root,'bin')+':'+process.env.PATH,CFSM_TEST_ROOT:root,CFSM_TEST_CUSTOM:custom?'1':'0'}
    })
    const calls=existsSync(join(root,'systemctl.log'))?readFileSync(join(root,'systemctl.log'),'utf8'):''
    if(custom){
      assert.notEqual(result.status,0)
      assert.match(result.stderr,/Custom timer path or drop-ins/)
      assert.equal(readFileSync(runner,'utf8'),initialRunner)
      assert.equal(readFileSync(timer,'utf8'),initialTimer)
      assert.doesNotMatch(calls,/daemon-reload|try-restart/)
    }else{
      assert.equal(result.status,0,result.stderr+'\n'+result.stdout)
      assert.match(result.stdout,/Full NodeQuality monthly schedule/)
      assert.match(readFileSync(runner,'utf8'),/Local-first NodeQuality report/)
      if(cron){
        assert.equal(readFileSync(cronPath,'utf8'),initialCron)
        assert.equal(calls,'')
      }else{
        assert.match(readFileSync(timer,'utf8'),/^OnCalendar=\*-\*-01 03:00:00 Asia\/Shanghai$/m)
        assert.match(readFileSync(timer,'utf8'),/^Persistent=true$/m)
        assert.match(calls,/daemon-reload/)
        assert.match(calls,/try-restart cfsm-nodequality.timer/)
        assert.doesNotMatch(calls,/enable|start cfsm-nodequality.service/)
      }
    }
    assert.equal(existsSync(join(root,'lock')),false)
  }finally{rmSync(root,{recursive:true,force:true})}
}

test('monthly migration upgrades standard timer without enabling paused timers', () => simulateMonthlyUpgrade())
test('monthly migration preserves paused fallback cron', () => simulateMonthlyUpgrade({cron:true}))
test('monthly migration refuses custom systemd drop-ins before replacing runner', () => simulateMonthlyUpgrade({custom:true}))
