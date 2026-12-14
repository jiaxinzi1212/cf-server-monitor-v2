// Normalize the upstream CSV to the precise CFSM scope. Keep the original
// measurement semantics, not raw destination addresses or unrelated records.
const MARKER = 'CFSM TQ CSV v2'
const HEADER = '网络,IP版本,省份,运营商,域名,IP,状态,发送,收到,丢包率(%),平均延迟ms,线路,回程连接耗时ms,回程TLS握手耗时ms,去程连接耗时ms,去程TLS握手耗时ms,iPerf3重传次数,iPerf3方向'
const CARRIERS = ['电信','联通','移动']
const DOMESTIC = ['回程重传','回程速度','去程速度','回程延迟','去程延迟']
const APPLE = ['下载重传','下载速度','上传速度','下载延迟','上传延迟']
const STATUS = /^(?:OK|FAIL|FAILED|SKIP|TIMEOUT|ERROR)$/i
const NAME = /^[^,\r\n\x00-\x1f\x7f]{1,100}$/
const NUMBER = /^\d+(?:\.\d+)?$/
const UNAVAILABLE = /^(?:-|failed|fail|-1|)$/i
const LIMIT = 128 * 1024
function numeric(v, suffix='') {
  if (NUMBER.test(v) && Number.isFinite(Number(v))) return v+suffix
  if (UNAVAILABLE.test(v)) return /^fail/i.test(v)?'failed':'-'
  return null
}
function handshake(v, speed) {
  if (speed==='failed') return 'failed'
  if (speed==='-') return '-'
  // Upstream speedtest_latency_text displays half of the TLS value.
  return NUMBER.test(v) ? String(Math.floor(Number(v)/2+0.5))+'ms' : numeric(v,'ms')
}
function speed(v) {return numeric(v,'Mbps')}
function retrans(v) {
  if (/^\d+(?:\.\d+)?%$/.test(v) && Number.isFinite(parseFloat(v))) return v
  return numeric(v)
}
function name(v) {return typeof v==='string' && NAME.test(v) && v===v.trim()}
function family(v) {return v==='IPv4'||v==='IPv6'}
function gd(v) {return /^(?:广东(?:省)?|广州(?:市)?|深圳(?:市)?)$/.test(v)}
function algorithm(v) {return /^[A-Za-z0-9_.+-]{1,50}$/.test(v)?v:'-'}
function csvRow(fields, keep) {
  const row=Array(18).fill('')
  for(const i of keep) row[i]=fields[i]||''
  return row.join(',')
}
function speedRow(fields, kind) {
  const u=speed(fields[7]||''), d=speed(fields[9]||''), r=retrans(fields[8]||'')
  if(u===null||d===null||r===null)return null
  const ul=handshake(fields[13]||'',u), dl=handshake(fields[15]||'',d)
  if(ul===null||dl===null)return null
  return kind==='AppleCDN'?[fields[2],r,d,u,dl,ul]:
    [kind==='广东'?((gd(fields[3])?fields[3]:'广东')+fields[2]):fields[2],r,u,d,ul,dl]
}
function table(heading,cols,rows) {return {heading,columns:[heading,...cols],rows}}
export function parseTqCsvV2(value) {
  if(typeof value!=='string'||new TextEncoder().encode(value).length>LIMIT||!value.startsWith(MARKER+'\n'))return null
  const lines=value.slice(MARKER.length+1).replace(/^\uFEFF/,'').replace(/\r\n/g,'\n').split('\n')
  if(lines.shift()!==HEADER)return null
  const v4=new Map(), v6Speed=new Map(), apple=new Map(), quality=[], intl=[], tcp=[], normalized=[]
  let config=null
  for(const line of lines){
    if(!line)continue
    if(line.length>2048||/[\x00-\x1f\x7f]/.test(line))return null
    const f=line.split(',')
    const kind=f[0], label=f[1], carrier=f[2], city=f[3], status=f[6]
    if(kind==='三网单线程速度'){
      if(!STATUS.test(status||''))return null
      let group
      if(label==='广东'){
        if(!CARRIERS.includes(carrier)||v4.has(carrier)||!gd(city))return null
        group=v4
      }else if(label==='IPv6'){
        // Upstream has no Guangdong CT/CU IPv6 single-thread endpoints.
        // Do not retain even the unused Chongqing placeholder.
        if(carrier==='重庆移动')continue
        if(carrier!=='深圳移动'||v6Speed.has(carrier))return null
        group=v6Speed
      }else if(label==='AppleCDN'){
        if(!['Apple IPv4','Apple IPv6'].includes(carrier)||apple.has(carrier))return null
        group=apple
      }else return null // reject accidental Beijing/Shanghai speed runs
      const row=speedRow(f,label)
      if(!row)return null
      group.set(carrier,row)
      normalized.push(csvRow(f,[0,1,2,3,6,7,8,9,13,15]))
    }else if(kind==='三网单线程配置'){
      if(config||label!=='TCP')return null
      config={cc:algorithm(carrier||''),qdisc:algorithm(city||'')}
      f[2]=config.cc;f[3]=config.qdisc
      normalized.push(csvRow(f,[0,1,2,3,6]))
    }else if(kind==='三网'){
      if(!family(label)||!gd(carrier)||!CARRIERS.includes(city))continue
      if(!STATUS.test(status||''))continue
      const loss=numeric(f[9]||'','%'), latency=numeric(f[10]||'','ms')
      if(loss===null||latency===null)continue
      const route=name(f[11])?f[11]:'-'
      if(quality.length>=24)return null
      quality.push({family:label,carrier:carrier+city,status:status.toUpperCase(),loss,latency,route})
      f[11]=route
      normalized.push(csvRow(f,[0,1,2,3,6,9,10,11]))
    }else if(kind==='国际互联'){
      if(!family(label)||!name(carrier)||!STATUS.test(status||''))continue
      if(f[11]==='iPerf3'){
        if(!['upload','download'].includes(f[17]))continue
        const latency=numeric(f[10]||'','ms'), ret=retrans(f[16]||'')
        if(latency===null||ret===null)continue
        if(tcp.length>=160)return null
        const region=name(f[12])?f[12]:'-'
        tcp.push({family:label,region,node:carrier,direction:f[17],status:status.toUpperCase(),latency,retrans:ret})
        f[12]=region
        normalized.push(csvRow(f,[0,1,2,3,6,10,11,12,16,17]))
      }else if(f[11]==='TCP443'){
        const latency=numeric(f[10]||'','ms'), loss=numeric(f[9]||'','%')
        if(latency===null||loss===null)continue
        if(intl.length>=100)return null
        const category=name(city)?city:'-'
        intl.push({family:label,node:carrier,category,status:status.toUpperCase(),latency,loss})
        f[3]=category
        normalized.push(csvRow(f,[0,1,2,3,6,9,10,11]))
      }
    }
  }
  // A real three-carrier Guangdong speedtest and TCP config are mandatory.
  // IPv6/international rows can be absent when the upstream cannot collect
  // them; the viewer must explicitly say unavailable, never invent values.
  if(v4.size!==3||!config)return null
  const groups=[table('IPv4',DOMESTIC,CARRIERS.map(c=>v4.get(c)))]
  if(v6Speed.size)groups.push(table('IPv6',DOMESTIC,[v6Speed.get('深圳移动')]))
  if(apple.size)groups.push(table('国际方向',APPLE,['Apple IPv4','Apple IPv6'].filter(c=>apple.has(c)).map(c=>apple.get(c))))
  const text=[MARKER,HEADER,...normalized].join('\n')
  return {version:2,text,groups,quality,intl,tcp,config}
}
