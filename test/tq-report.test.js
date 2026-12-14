import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import {
  parseTqReport, parseGuangdongTqReport, tqExternalUrl, tqLocalResponse,
  tqReportPath, storeTqReport, latestTqReport, getLatestTqReports,
  MAX_TQ_REPORT_BYTES
} from '../src/utils/tq-report.js'

// Synthetic table matching show_speedtest_results() in the upstream core.
// All measured values are fixtures, not live measurements.
const fixture = [
  '单线程测速',
  '  IPv4  回程重传  回程速度  去程速度  回程延迟  去程延迟',
  '  广州电信  0.1%  250.12Mbps  98.22Mbps  72ms  83ms',
  '  广州联通  15.2%  80.23Mbps  180.00Mbps  172ms  252ms',
  '  广东移动  failed  failed  0.20Mbps  failed  -',
  '  注：代理速度由回程速度+下载速度的短板决定。'
].join('\n')

const csvHeader = '网络,IP版本,省份,运营商,域名,IP,状态,发送,收到,丢包率(%),平均延迟ms,线路,回程连接耗时ms,回程TLS握手耗时ms,去程连接耗时ms,去程TLS握手耗时ms,iPerf3重传次数,iPerf3方向'
const csvRows = [
  '三网单线程速度,广东,电信,广东,192.0.2.1,,OK,250.12,0.1%,98.22,,,,144,,166',
  '三网单线程速度,广东,联通,广东,192.0.2.2,,OK,80.23,15.2%,180.00,,,,344,,504',
  '三网单线程速度,广东,移动,广东,,,FAIL,failed,failed,0.20,,,,failed,,-',
  '三网单线程速度,IPv6,深圳移动,深圳移动,2001:db8::1,,OK,103.5,1.3%,80.5,,,,140,,160',
  '三网单线程速度,IPv6,重庆移动,重庆移动,,,SKIP,-,-,-,,,,-,,-',
  '三网单线程速度,AppleCDN,Apple IPv4,Apple IPv4,example.com,,OK,26.8,0.00%,150.3,,,,326,,400',
  '三网单线程速度,AppleCDN,Apple IPv6,Apple IPv6,example.com,,OK,18.5,0.00%,95.5,,,,370,,334',
  '三网单线程配置,TCP,bbr,fq,,,OK,4096 131072 4096000,4096 16384 4096000,4096000,4096000,1,1',
  '三网,IPv4,广东,电信,example.com,192.0.2.3,OK,30,30,0.00,151.2,CTGNet',
  '三网,IPv6,广东,电信,example.com,2001:db8::2,OK,30,30,0.00,162.4,CTGNet',
  '三网,IPv6,广东,联通,example.com,2001:db8::3,OK,30,30,0.00,166.2,AS4837',
  '三网,IPv6,广东,移动,example.com,2001:db8::4,OK,30,29,3.33,178.1,CMI',
  '三网,IPv4,北京,电信,example.com,192.0.2.10,OK,30,30,0.00,151.2,Other',
  '国际互联,IPv4,Telegram DC1,网站,example.com,192.0.2.4,OK,30,30,0.00,8.3,TCP443',
  '国际互联,IPv6,Cloudflare,CDN,example.com,2001:db8::5,OK,30,29,3.33,1.1,TCP443',
  '国际互联,IPv6,Tokyo,延迟,example.com,2001:db8::6,OK,0,0,0.00,93.2,iPerf3,亚洲,asia,,,2,download',
  '国际互联,IPv4,Tokyo,延迟,example.com,192.0.2.5,FAIL,0,0,100.00,-1,iPerf3,亚洲,asia,,,-,upload',
  '三网大包,IPv4,广东,电信,example.com,192.0.2.7,OK,30,30,0,8,ignored'
]
const csvFixture='CFSM TQ CSV v2\n\uFEFF'+csvHeader+'\n'+csvRows.join('\n')
const coreFixture = [
  '#!/bin/bash',
  'speedtest_group_specs() {',
  '  printf "%s" "nationwide"',
  '}',
  'speedtest_applecdn_tests_enabled() {',
  '  return 1',
  '}',
  'load_remote_applecdn6_nodes() {',
  '  while false; do',
  '    case "$1" in',
  '      深圳) label="深圳移动" ;;',
  '      重庆) label="重庆移动" ;;',
  '    esac',
  '  done',
  '}',
  'main() {',
  '  if [ "$ipv4_enabled" -eq 1 ] && [ "$test_cdn" -eq 1 ]; then',
  '    :',
  '  fi',
  '  SPEEDTEST_ROWS+=("IPv6;${values[0]};${values[1]};")',
  '  if false; then',
  '        SPEEDTEST_ROWS+=("IPv6;${ipv6_values[0]};${ipv6_values[1]};")',
  '  fi',
  '}'
].join('\n').replaceAll('\\${','${')

test('Guangdong TQ table preserves actual directions and failures, strips ANSI', () => {
  const parsed = parseGuangdongTqReport('\x1b[36m'+fixture.replaceAll('250.12Mbps','\x1b[32m250.12Mbps\x1b[0m')+'\x1b[0m')
  assert.equal(parsed.groups.length,1)
  assert.deepEqual(parsed.groups[0].rows[0],['广州电信','0.1%','250.12Mbps','98.22Mbps','72ms','83ms'])
  assert.deepEqual(parsed.groups[0].rows[2],['广东移动','failed','failed','0.20Mbps','failed','-'])
  assert.equal(parseGuangdongTqReport(parsed.text).text,parsed.text)
  assert.doesNotMatch(parsed.text,/\x1b/)
})

test('incomplete, duplicate-carrier, additional province or invalid metrics cannot overwrite TQ', () => {
  assert.equal(parseGuangdongTqReport(fixture.replace(/^.*广州联通.*\n/m,'')),null)
  assert.equal(parseGuangdongTqReport(fixture.replace('广州联通','广州电信')),null)
  assert.equal(parseGuangdongTqReport(fixture.replace('IPv4','IPv6')),null)
  assert.equal(parseGuangdongTqReport(fixture.replace('72ms','fast')),null)
  assert.equal(parseGuangdongTqReport(fixture.replace('250.12Mbps','-99Mbps')),null)
  assert.equal(parseGuangdongTqReport(fixture.replace(/^.*注：.*$/m,'')),null)
  assert.equal(parseGuangdongTqReport(fixture+'\n'+fixture),null)
  assert.equal(parseTqReport('x'.repeat(MAX_TQ_REPORT_BYTES+1)),null)
  const twoGroups=fixture.replace('  注：',fixture.split('\n').slice(1,5).join('\n')+'\n  注：')
  assert.ok(parseTqReport(twoGroups))
  assert.equal(parseGuangdongTqReport(twoGroups),null)
})

test('TQ local HTML escapes values and renders measured colors and safe backup links', async () => {
  const response=tqLocalResponse({report_text:fixture.replace('广州电信','<img src=x>广州电信'),report_url:'https://tcpquality.ibsgss.uk/r/abc',tested_at:1797218645000},'<script>alert(1)</script>')
  assert.equal(response.status,200)
  const html=await response.text()
  assert.match(html,/广东三网 · IPv4 单线程测速/)
  assert.match(html,/class="good">250\.12Mbps/)
  assert.match(html,/class="warn">172ms/)
  assert.match(html,/class="bad">252ms/)
  assert.match(html,/class="bad">failed/)
  assert.match(html,/class="muted">-/)
  assert.match(html,/&lt;img src=x&gt;广州电信/)
  assert.doesNotMatch(html,/<script>|<img /)
  assert.match(html,/href="https:\/\/tcpquality\.ibsgss\.uk\/r\/abc"/)
  assert.match(response.headers.get('Content-Security-Policy'),/default-src 'none'/)
  assert.equal(tqExternalUrl('https://tcpquality.ibsgss.uk.evil/r/abc'),'')
  assert.equal(tqExternalUrl('javascript:alert(1)'),'')
  assert.equal(tqReportPath('a&b'),'/api/tq-open?id=a%26b')
})

test('TQ creates and retains independent history without querying or deleting NQ',async () => {
  const calls=[]
  const db={prepare(sql){
    let args=[]
    const q={
      bind(...values){args=values;return q},
      async run(){calls.push({sql,args})},
      async first(){calls.push({sql,args});return {report_url:'local:tcpquality',report_text:fixture,tested_at:123}},
      async all(){calls.push({sql,args});return {results:[{server_id:'test',tested_at:123}]}}
    }
    return q
  }}
  const parsed=parseGuangdongTqReport(fixture)
  await storeTqReport(db,'test',parsed,'',123)
  assert.equal((await latestTqReport(db,'test')).report_text,fixture)
  assert.deepEqual((await getLatestTqReports(db)).get('test'),{tq_url:'/api/tq-open?id=test',tq_updated_at:123})
  assert.ok(calls.some(x=>x.sql.startsWith('INSERT INTO tcpquality_reports')&&x.args[1]==='local:tcpquality'))
  assert.ok(calls.some(x=>x.sql.startsWith('DELETE FROM tcpquality_reports')&&x.sql.includes('LIMIT 24')))
  assert.equal(calls.filter(x=>x.sql.startsWith('CREATE TABLE')).length,1)
  assert.ok(calls.every(x=>!x.sql.includes('nodequality_reports')))
})

const installer = readFileSync(new URL('../public/tq-install.sh',import.meta.url),'utf8')
const runner=installer.split("<<'RUNNER_EOF'\n")[1].split('\nRUNNER_EOF\n')[0]

test('TQ installer and runner parse; monthly timer and shared lock are correct',()=>{
  for(const code of [installer,runner]){
    const result=spawnSync('bash',['-n'],{input:code,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
  }
  assert.match(runner,/--province gd --speedtest --intl --no-rank-upload/)
  assert.match(runner,/LOCK_DIR=\/tmp\/cfsm-nodequality\.lock/)
  assert.match(installer,/^OnCalendar=\*-\*-01 05:00:00 Asia\/Shanghai$/m)
  assert.match(installer,/^Persistent=false$/m)
  assert.match(installer,/ExecStart=\/usr\/local\/bin\/cfsm-tcpquality --scheduled/)
  assert.doesNotMatch(installer,/systemctl (?:enable|restart) cfsm-nodequality/)
  assert.match(runner,/last-scheduled-attempt/)
})

function runMocked({locked=false,incomplete=false,scheduled=false,day='01',hour='05',already=false,drift=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'cfsm-tq-test-'))
  try{
    mkdirSync(join(root,'bin'))
    writeFileSync(join(root,'config.conf'),'SERVER_ID="test"\nSECRET="fixture-only"\nWORKER_URL="https://example.invalid/update"\n')
    writeFileSync(join(root,'bin','id'),'#!/bin/bash\necho 0\n',{mode:0o700})
    writeFileSync(join(root,'bin','date'),[
      '#!/bin/bash',
      'case "$1" in',
      '  +%d) echo '+day+';;',
      '  +%H) echo '+hour+';;',
      '  +%Y%m) echo 202701;;',
      '  +%s) echo 1798750800;;',
      '  *) exec /bin/date "$@";;',
      'esac'
    ].join('\n'),{mode:0o700})
    if(already){
      mkdirSync(join(root,'state'))
      writeFileSync(join(root,'state','last-scheduled-attempt'),'202701\n')
    }
    writeFileSync(join(root,'upstream.sh'),[
      '#!/bin/bash',
      'set -e',
      'test "$*" = "--province gd --speedtest --intl --no-rank-upload"',
      'grep -Fq "广东|cn-guangzhou|unlimited" "$(dirname "$0")/runTcpQuality-core.sh"',
      'grep -Fq "重庆) continue ;;" "$(dirname "$0")/runTcpQuality-core.sh"',
      'grep -Fq "CFSM: omit extra IPv4 large packet suite" "$(dirname "$0")/runTcpQuality-core.sh"',
      'printf "upstream fixture ran\\n"',
      'if [ -f "$CFSM_TEST_ROOT/report.csv" ]; then cp "$CFSM_TEST_ROOT/report.csv" "$TCPQUALITY_OUTPUT_DIR/zstatic_nping_20270101.csv"; fi'
    ].join('\n'))
    writeFileSync(join(root,'core.sh'),drift?coreFixture.replace('重庆) label="重庆移动" ;;','重庆) : ;;'):coreFixture)
    writeFileSync(join(root,'rootfs.sh'),'#!/bin/bash\nexit 0\n')
    if(!incomplete)writeFileSync(join(root,'report.csv'),csvFixture.split('\n').slice(1).join('\n'))
    writeFileSync(join(root,'bin','curl'),[
      '#!/bin/bash','set -eu','URL=""; OUT=""; PAYLOAD=""',
      'while [ "$#" -gt 0 ]; do case "$1" in',
      '  -o) OUT="$2"; shift 2;;',
      '  --data-binary) PAYLOAD=$(printf "%s" "$2" | cut -c2-); shift 2;;',
      '  https://*) URL="$1"; shift;;',
      '  *) shift;; esac; done',
      'case "$URL" in',
      '  https://raw.githubusercontent.com/ibsgss/TcpQuality/main/runTcpQuality.sh) cp "$CFSM_TEST_ROOT/upstream.sh" "$OUT";;',
      '  https://raw.githubusercontent.com/ibsgss/TcpQuality/main/runTcpQuality-core.sh) cp "$CFSM_TEST_ROOT/core.sh" "$OUT";;',
      '  https://raw.githubusercontent.com/ibsgss/TcpQuality/main/runTcpQuality-rootfs.sh) cp "$CFSM_TEST_ROOT/rootfs.sh" "$OUT";;',
      '  https://example.invalid/api/tq-report) cp "$PAYLOAD" "$CFSM_TEST_ROOT/payload.json"; printf "%s" \'{"success":true,"report_mode":"local","report_url":"/api/tq-open?id=test"}\' > "$OUT";;',
      '  *) exit 1;; esac'
    ].join('\n'),{mode:0o700})
    let code=runner
    for(const [from,to] of [
      ['/var/log/cfsm-tcpquality.log',join(root,'runner.log')],
      ['/tmp/cfsm-nodequality.lock',join(root,'lock')],
      ['/var/lib/cfsm-tcpquality',join(root,'state')],
      ['/etc/config/cf-probe/config.conf',join(root,'config.conf')],
      ['/tmp/cfsm-tq-local.XXXXXX',join(root,'tq.XXXXXX')]
    ]) code=code.replaceAll(from,to)
    if(locked)mkdirSync(join(root,'lock'))
    const result=spawnSync('bash',scheduled?['-s','--','--scheduled']:['-s'],{input:code,encoding:'utf8',cwd:root,timeout:15000,
      env:{...process.env,HOME:root,PATH:join(root,'bin')+':'+process.env.PATH,CFSM_TEST_ROOT:root}})
    const log=existsSync(join(root,'runner.log'))?readFileSync(join(root,'runner.log'),'utf8'):''
    if(scheduled && (day!=='01'||hour!=='05'||already)){
      assert.equal(result.status,0,result.stdout+'\n'+result.stderr)
      assert.equal(existsSync(join(root,'payload.json')),false)
      if(already)assert.match(log,/Monthly TQ already attempted/)
      return
    }
    if(locked||incomplete||drift){
      assert.notEqual(result.status,0,result.stdout+'\n'+result.stderr)
      assert.equal(existsSync(join(root,'payload.json')),false)
      assert.equal(existsSync(join(root,'lock')),locked)
      assert.match(log,locked?/already running/:drift?/upstream scope adapter changed/:/no unique completed TQ CSV/)
      if(scheduled) assert.equal(existsSync(join(root,'state','last-scheduled-attempt')),incomplete&&!locked)
      return
    }
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr+'\n'+log)
    assert.equal(existsSync(join(root,'lock')),false)
    const payload=JSON.parse(readFileSync(join(root,'payload.json'),'utf8'))
    assert.equal(payload.id,'test')
    assert.equal(payload.secret,'fixture-only')
    assert.ok(parseGuangdongTqReport(payload.report_text))
    assert.doesNotMatch(payload.report_text,/progress|rootfs cleaned|fixture-only/)
    assert.match(log,/uploaded: \/api\/tq-open\?id=test \(local\)/)
    if(scheduled)assert.equal(readFileSync(join(root,'state','last-scheduled-attempt'),'utf8'),'202701\n')
    else assert.equal(existsSync(join(root,'state','last-scheduled-attempt')),already)
  }finally{rmSync(root,{recursive:true,force:true})}
}
test('TQ runner uploads only final completed scoped CSV (mocked upstream/CF)',()=>runMocked())
test('TQ runner rejects missing CSV and releases own lock',()=>runMocked({incomplete:true}))
test('TQ runner does not delete an active NQ shared lock',()=>runMocked({locked:true}))


test('TQ scheduled mode runs day 1 at 05:00, only one automatic attempt per month',()=>{
  runMocked({scheduled:true})
  runMocked({scheduled:true,day:'15'})
  runMocked({scheduled:true,hour:'04'})
  runMocked({scheduled:true,already:true})
})
test('TQ scheduled failure consumes only one attempt; lock conflict does not',()=>{
  runMocked({scheduled:true,incomplete:true})
  runMocked({scheduled:true,locked:true})
})
test('TQ manual testing remains available outside schedule and after monthly attempt',()=>{
  runMocked({day:'15',hour:'14'})
  runMocked({already:true,day:'15',hour:'14'})
})

function simulateInstall(backend) {
  const root=mkdtempSync(join(tmpdir(),'cfsm-tq-install-'))
  try{
    const systemd=join(root,'systemd')
    const cron=join(root,'cron.d')
    const busybox=join(root,'crontabs')
    const units=join(root,'units')
    for (const p of [join(root,'bin'),cron,busybox,units,join(root,'backups')]) mkdirSync(p)
    if(backend==='systemd')mkdirSync(systemd)
    const runnerPath=join(root,'cfsm-tcpquality')
    const timerPath=join(units,'cfsm-tcpquality.timer')
    const servicePath=join(units,'cfsm-tcpquality.service')
    const cronPath=join(cron,'cfsm-tcpquality')
    const rootCron=join(busybox,'root')
    const nqTimer=join(units,'cfsm-nodequality.timer')
    const nqCron=join(cron,'cfsm-nodequality')
    const oldNqCron='*/5 * * * * /usr/local/bin/cfsm-nodequality --scheduled # CFSM_NODEQUALITY\n# unrelated cron\n'
    writeFileSync(rootCron,oldNqCron+'*/10 * * * * '+runnerPath+' --scheduled # CFSM_TCPQUALITY\n')
    writeFileSync(nqTimer,'OnCalendar=*-*-01 03:00:00 Asia/Shanghai\n')
    writeFileSync(nqCron,'unchanged\n')
    writeFileSync(join(root,'config.conf'),'SERVER_ID=test\nSECRET=fixture-only\nWORKER_URL=https://example.invalid/update\n')
    writeFileSync(join(root,'bin','id'),'#!/bin/bash\necho 0\n',{mode:0o700})
    writeFileSync(join(root,'bin','systemctl'),'#!/bin/bash\nprintf "%s\\n" "$*" >> "$CFSM_TEST_ROOT/systemctl.log"\n',{mode:0o700})
    writeFileSync(join(root,'bin','pidof'),[
      '#!/bin/bash',
      'case "$CFSM_TEST_BACKEND:$1" in',
      '  busybox:crond|cron:cron) echo 123;;',
      '  *) exit 1;;',
      'esac'
    ].join('\n'),{mode:0o700})
    let code=installer
    for (const [from,to] of [
      ['/usr/local/bin/cfsm-tcpquality',runnerPath],
      ['/etc/systemd/system/cfsm-tcpquality.service',servicePath],
      ['/etc/systemd/system/cfsm-tcpquality.timer',timerPath],
      ['/etc/cron.d/cfsm-tcpquality',cronPath],
      ['/etc/crontabs/root',rootCron],
      ['/etc/crontabs',busybox],
      ['/etc/cron.d',cron],
      ['/run/systemd/system',systemd],
      ['/root/cfsm-nodequality-backups',join(root,'backups')],
      ['/etc/config/cf-probe/config.conf',join(root,'config.conf')],
      ['/tmp/cfsm-nodequality.lock',join(root,'lock')]
    ]) code=code.replaceAll(from,to)
    const run=()=>spawnSync('bash',['-s'],{input:code,encoding:'utf8',cwd:root,timeout:15000,
      env:{...process.env,HOME:root,PATH:join(root,'bin')+':'+process.env.PATH,CFSM_TEST_ROOT:root,CFSM_TEST_BACKEND:backend}})
    for(let i=0;i<2;i++){
      const result=run()
      assert.equal(result.status,0,result.stdout+'\n'+result.stderr)
      assert.match(result.stdout,/1st at 05:00 Asia\/Shanghai/)
      assert.equal(existsSync(join(root,'lock')),false)
      assert.equal(readFileSync(nqTimer,'utf8'),'OnCalendar=*-*-01 03:00:00 Asia/Shanghai\n')
      assert.equal(readFileSync(nqCron,'utf8'),'unchanged\n')
      assert.ok(readFileSync(rootCron,'utf8').startsWith(oldNqCron))
      if(backend==='systemd'){
        assert.match(readFileSync(timerPath,'utf8'),/^OnCalendar=\*-\*-01 05:00:00 Asia\/Shanghai$/m)
        assert.match(readFileSync(servicePath,'utf8'),/ --scheduled/)
        assert.match(readFileSync(rootCron,'utf8'),/# CFSM_NODEQUALITY/)
        assert.doesNotMatch(readFileSync(rootCron,'utf8'),/# CFSM_TCPQUALITY/)
        assert.equal(existsSync(cronPath),false)
        assert.doesNotMatch(readFileSync(join(root,'systemctl.log'),'utf8'),/cfsm-nodequality|start cfsm-tcpquality.service/)
      }else if(backend==='cron'){
        assert.match(readFileSync(cronPath,'utf8'),/root .* --scheduled # CFSM_TCPQUALITY/)
        assert.doesNotMatch(readFileSync(rootCron,'utf8'),/# CFSM_TCPQUALITY/)
      }else{
        assert.equal((readFileSync(rootCron,'utf8').match(/# CFSM_TCPQUALITY/g)||[]).length,1)
        assert.equal(existsSync(cronPath),false)
      }
    }
  }finally{rmSync(root,{recursive:true,force:true})}
}
for (const backend of ['systemd','cron','busybox']) {
  test('TQ monthly installer is idempotent and preserves NQ schedules: '+backend,()=>simulateInstall(backend))
}


test('TQ CSV v2 keeps real IPv4, supported Shenzhen IPv6, Apple and international records; drops IPs and extra provinces',()=>{
  const parsed=parseGuangdongTqReport(csvFixture)
  assert.ok(parsed)
  assert.equal(parsed.version,2)
  assert.deepEqual(parsed.groups.map(g=>g.heading),['IPv4','IPv6','国际方向'])
  assert.deepEqual(parsed.groups[0].rows[0],['广东电信','0.1%','250.12Mbps','98.22Mbps','72ms','83ms'])
  assert.deepEqual(parsed.groups[1].rows[0],['深圳移动','1.3%','103.5Mbps','80.5Mbps','70ms','80ms'])
  assert.deepEqual(parsed.groups[2].rows[0],['Apple IPv4','0.00%','150.3Mbps','26.8Mbps','200ms','163ms'])
  assert.deepEqual(parsed.config,{cc:'bbr',qdisc:'fq'})
  assert.equal(parsed.quality.filter(q=>q.family==='IPv6').length,3)
  assert.equal(parsed.intl.length,2)
  assert.equal(parsed.tcp.length,2)
  assert.doesNotMatch(parsed.text,/192\.0\.2\.|2001:db8|example\.com|重庆移动|北京|三网大包/)
  assert.deepEqual(parseGuangdongTqReport(parsed.text),parsed)
})
test('TQ CSV v2 rejects wider or incomplete speedtest and allows unavailable IPv6/international',()=>{
  assert.equal(parseGuangdongTqReport(csvFixture.replace('速度,广东,电信','速度,北京,电信')),null)
  assert.equal(parseGuangdongTqReport(csvFixture.replace(/^三网单线程速度,广东,联通.*\n/m,'')),null)
  assert.equal(parseGuangdongTqReport(csvFixture.replace(/^三网单线程配置.*\n/m,'')),null)
  const limited=parseGuangdongTqReport(csvFixture.split('\n').filter(line=>!line.includes('IPv6')&&!line.startsWith('国际互联')).join('\n'))
  assert.ok(limited)
  assert.equal(limited.quality.filter(q=>q.family==='IPv6').length,0)
  assert.equal(limited.intl.length,0)
})
test('TQ v2 original-like page retains separate speedtest, TCP and international data without fabricated IPv6',async()=>{
  const html=await tqLocalResponse({report_text:csvFixture,tested_at:1797218645000},'test').text()
  assert.match(html,/TcpQuality--最贴近你上网的综合体验/)
  assert.match(html,/广东三网 TCP 质量/)
  assert.match(html,/国际节点 TCP 互联测试/)
  assert.match(html,/拥塞控制 <b>bbr/)
  assert.match(html,/排队算法 <b>fq/)
  assert.match(html,/深圳移动/)
  assert.match(html,/Apple IPv4/)
  assert.match(html,/Telegram DC1/)
  assert.doesNotMatch(html,/192\.0\.2\.|2001:db8|重庆移动|北京电信/)
})
test('TQ refuses upstream scope adapter drift before any scheduled attempt',()=>runMocked({scheduled:true,drift:true}))
