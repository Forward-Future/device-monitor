'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const dns = require('node:dns');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { startHub } = require('../../server');
const { Access, validKey, localOperatorLink } = require('../../access');
const { HistoryStore } = require('../../history');
const transport = require('../../transport');
const alerts = require('../../alerts');
const root = path.resolve(__dirname, '../..');

function temp(t, beforeDelete = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-security-test-'));
  t.after(() => {
    beforeDelete();
    if (path.dirname(dir) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('dm-security-test-')) throw Error('Unsafe test directory');
    fs.rmSync(dir, {recursive:true,force:true,maxRetries:3});
  });
  return dir;
}
async function fixture(t, options = {}, prepare = () => {}) {
  let h;
  const dataDir = temp(t, () => h?.close());
  prepare(dataDir);
  h = await startHub({port:0,dataDir,fixture:true,publicUrl:'https://hub.test', ...options});
  const base = 'http://127.0.0.1:' + h.port;
  const proxy = {Host:'hub.test','X-Forwarded-For':'192.168.1.10','X-Forwarded-Proto':'https'};
  function call(url, {method='GET',key,body,headers={},remote=false}={}) {
    // A real proxy sets Host; browser Fetch deliberately cannot override it.
    return new Promise((resolve,reject) => {
      const req=http.request(base + url, {method,headers:{ ...(remote ? proxy : {}), ...(key ? {Authorization:'Bearer '+key} : {}), ...(body ? {'Content-Type':'application/json'} : {}), ...headers}}, async res=>{
        try { resolve(new Response(await transport.readBytes(res,4e6),{status:res.statusCode,headers:res.headers})); } catch(e) {reject(e);}
      });
      req.on('error',reject);req.end(body && JSON.stringify(body));
    });
  }
  async function invite(kind, id, dest = 'https://hub.test') {
    const r = await call('/api/invites',{method:'POST',key:h.localKey,body:{kind,origin:dest,id}});
    assert.equal(r.status, 200); const {code}=await r.json(); assert.ok(validKey(code)); return code;
  }
  return {h,base,call,invite,dataDir};
}
test('legacy master, cookies, raw pairing codes and credential-bearing info are retired',async t=>{
  const old=crypto.randomBytes(12).toString('hex');
  const {h,call,dataDir:dir}=await fixture(t,{},d=>fs.writeFileSync(path.join(d,'config.json'),JSON.stringify({token:old,energy:{rate:1}})));
  assert.equal((await call('/api/devices',{key:old})).status,401);
  assert.equal((await call('/api/devices',{headers:{Cookie:'dm_key='+old}})).status,401);
  assert.equal((await call('/api/report',{method:'POST',body:{id:'box',token:old}})).status,401);
  assert.equal((await call('/api/pair',{method:'POST',body:{code:'123456'}})).status,403);
  assert.equal((await call('/api/info?nonce=abcdef0123456789').then(r=>r.json())).proof,undefined);
  const info=await call('/api/info',{key:h.localKey}).then(r=>r.json());
  assert.equal(info.app,'device-monitor'); assert.equal(info.token,undefined);
  for(const name of ['config.json','config.json.bak']) assert.ok(!fs.readFileSync(path.join(dir,name),'utf8').includes(old));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'config.json'))).energy.rate,1);
});
test('invitations bind role and origin; reports bind identity and management stays separate',async t=>{
  const {call,invite}=await fixture(t);
  const code=await invite('desktop');
  assert.equal((await call('/api/pair',{method:'POST',key:code})).status,403);
  assert.equal((await call('/api/session',{method:'POST',key:code,remote:true})).status,403);
  const paired=await call('/api/pair',{method:'POST',key:code,remote:true}).then(r=>r.json());
  assert.ok(validKey(paired.client)); assert.ok(validKey(paired.agent)); assert.notEqual(paired.client,paired.agent);
  assert.equal((await call('/api/pair',{method:'POST',key:code,remote:true})).status,403);
  assert.equal((await call('/api/report',{method:'POST',key:paired.client,body:{id:paired.id}})).status,401);
  assert.equal((await call('/api/report',{method:'POST',key:paired.agent,body:{id:paired.id,hostname:'device'}})).status,200);
  assert.equal((await call('/api/report',{method:'POST',key:paired.agent,body:{id:paired.id}})).status,429);
  for(const resource of ['/api/alerts','/api/devices','/api/remote']) assert.equal((await call(resource,{key:paired.agent})).status,401);
  const second=await call('/api/pair',{method:'POST',key:await invite('desktop'),remote:true}).then(r=>r.json());
  assert.equal((await call('/api/report',{method:'POST',key:second.agent,body:{id:paired.id}})).status,403);
  assert.equal((await call('/api/devices/'+paired.id,{key:paired.agent,method:'DELETE'})).status,401);
  const replacement=await call('/api/pair',{method:'POST',key:await invite('desktop',paired.id),remote:true}).then(r=>r.json());
  assert.equal(replacement.id,paired.id);
  assert.equal((await call('/api/devices',{key:paired.client})).status,401);
  assert.equal((await call('/api/devices',{key:replacement.client})).status,200);
  assert.equal((await call('/api/devices/'+paired.id,{method:'DELETE',key:replacement.client})).status,200);
  assert.equal((await call('/api/devices',{key:replacement.client})).status,401);
});
test('browser credentials stay out of cookies and URLs and can be revoked',async t=>{
  const {call,invite,h,base}=await fixture(t);
  const ticket=await invite('browser',null,base);
  const res=await call('/api/session',{method:'POST',key:ticket});assert.equal(res.status,200);assert.equal(res.headers.get('set-cookie'),null);
  const {token}=await res.json();assert.ok(validKey(token));
  assert.equal((await call('/api/devices',{headers:{Cookie:'dm_key='+token}})).status,401);
  assert.equal((await call('/api/devices',{key:token})).status,200);
  assert.equal((await call('/api/logout',{key:token,method:'POST'})).status,200);
  assert.equal((await call('/api/devices',{key:token})).status,401);
  assert.equal((await call('/api/invites',{key:h.localKey,method:'POST',body:{kind:'agent',origin:base}})).status,400);
  assert.equal((await call('/api/session',{method:'POST',key:ticket})).status,403);
  const access=new Access({},path.join(temp(t),'config.json'));const exp=access.issue('browser',base);access.invites.values().next().value.until=0;
  assert.equal(access.redeem(exp,'browser',base),null);
  const source=fs.readFileSync(path.join(root,'public/session.js'),'utf8');
  const location=new URL('https://hub.test/');let sent;
  const ctx={URL,Headers,location,sessionStorage:{getItem:()=>token},fetch:(u,o)=>{sent=o;return Promise.resolve({status:200});}};
  vm.runInNewContext(source,ctx);
  await vm.runInNewContext("hubFetch('/api/devices')",ctx);
  assert.equal(sent.headers.get('Authorization'),'Bearer '+token);assert.equal(sent.credentials,'omit');assert.equal(sent.redirect,'error');
  assert.throws(()=>vm.runInNewContext("hubFetch('https://hub.test:8080/api/devices')",ctx),/Invalid dashboard/);
});
test('bootstrap tickets are single use, HTTPS only and cannot authorize the dashboard',async t=>{
  const {call,invite}=await fixture(t);
  for(const endpoint of ['/install.sh','/install.ps1']){
    const ticket=await invite('agent');
    assert.equal((await call(endpoint,{key:ticket})).status,403);
    const res=await call(endpoint,{key:ticket,remote:true});assert.equal(res.status,200);const script=await res.text();
    assert.ok(script.includes('https://hub.test'));assert.ok(!script.includes('__TOKEN__'));assert.ok(!script.includes(ticket));
    const newKey=/TOKEN\s*=\s*'([A-Za-z0-9_-]{43})'/i.exec(script)[1];assert.ok(validKey(newKey));
    assert.equal((await call('/api/devices',{key:newKey})).status,401);
    assert.equal((await call(endpoint,{key:ticket,remote:true})).status,403);
  }
  const browserScript=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
  assert.match(browserScript,/--proto '=https'/);assert.match(browserScript,/-MaximumRedirection 0/);
});
test('malformed targets fail per request; unknown upload is refused before its body arrives',async t=>{
  const {h,call}=await fixture(t);
  async function status(target,method='GET',headers={}) {
    return new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:h.port,path:target,method,headers,timeout:2000},res=>{
      res.resume();resolve(res.statusCode);req.destroy();
    });req.on('error',reject);req.on('timeout',()=>req.destroy(Error('Server awaited untrusted body')));if(method==='POST')req.flushHeaders();else req.end();});
  }
  assert.equal(await status('//['),400);assert.equal(await status('/\\test'),400);
  assert.equal(await status('/api/report','POST',{'Content-Length':900000}),401);
  assert.equal((await call('/api/devices',{key:h.localKey})).status,200);
  assert.equal((await call('/api/remote/https',{method:'POST',key:h.localKey,body:{enable:true}})).status,403);
});
test('history migration separates collisions, survives retry, and enforces retention and permissions',t=>{
  const dir=temp(t),legacy=path.join(dir,'history');fs.mkdirSync(legacy);
  const minute=Math.floor(Date.now()/60000)*60000;
  const old=path.join(legacy,'rack_1.ndjson');
  const data=[{id:'rack.1',t:minute,cpu:11,n:1},{id:'rack_1',t:minute,cpu:77,n:1},{t:minute-60000,cpu:33}].map(x=>JSON.stringify(x)).join('\n')+'\n';
  fs.writeFileSync(old,data);
  let hist=new HistoryStore(dir,['rack.1','rack_1']);
  assert.notEqual(hist.file('rack.1'),hist.file('rack_1'));assert.notEqual(hist.file('A'),hist.file('a'));
  assert.equal(hist.minutes.get('rack.1')[0].cpu,11);assert.equal(hist.minutes.get('rack_1')[0].cpu,77);
  assert.ok(fs.existsSync(old+'.unassigned'));fs.writeFileSync(old,data);
  hist=new HistoryStore(dir,['rack.1','rack_1']);
  assert.equal(hist.minutes.get('rack.1')[0].n,1);
  hist.remove('rack.1');assert.ok(fs.existsSync(hist.file('rack_1')));
  if(process.platform!=='win32'){
    assert.equal(fs.statSync(legacy).mode & 0o777,0o700);
    assert.equal(fs.statSync(hist.file('rack_1')).mode & 0o777,0o600);
  }
  for(let i=0;i<10000;i++) hist.add('fast',{t:minute+i,cpu:2});
  assert.ok(hist.raw.get('fast').length<=10);assert.ok(hist.pending.get('fast').samples.length<=10);
});
test('DNS socket lookup fails closed on mixed, changed and failed answers and permits private LAN',async t=>{
  let answers=[{address:'192.168.1.8',family:4}];
  t.mock.method(dns,'lookup',(host,opts,cb)=>cb(answers instanceof Error ? answers:null,answers));
  const resolve=()=>new Promise((ok,no)=>alerts.publicLookup('alerts.test',{all:true},(e,a)=>e?no(e):ok(a)));
  assert.equal((await resolve())[0].address,'192.168.1.8');
  answers.push({address:'127.0.0.1',family:4});await assert.rejects(resolve(),/Blocked/);
  answers=[{address:'0:0:0:0:0:ffff:7f00:1',family:6}];await assert.rejects(resolve(),/Blocked/);
  answers=new Error('lookup failed');await assert.rejects(resolve(),/lookup failed/);
  assert.equal((await alerts.post('http://127.0.0.1/',{})).ok,false);
});
test('alert errors discard response bodies, and fixtures never send notifications',async t=>{
  let destroyed=false, lookup;
  t.mock.method(http,'request',(u,opts,cb)=>{lookup=opts.lookup;return {on(){},end(){cb({statusCode:503,destroy(){destroyed=true},get body(){throw Error('Error body was read')}});}};});
  const result=await alerts.post('http://alerts.example/hook',{});
  assert.deepEqual(result,{ok:false,error:'HTTP 503'});assert.equal(lookup,alerts.publicLookup);assert.equal(destroyed,true);
});
test('transport rejects unsafe destinations and caps decoded metadata before JSON parsing',async()=>{
  for (const url of ['http://192.168.1.10:7777','https://a@example.test','https://example.test/path']) assert.equal(transport.origin(url),null);
  assert.equal(transport.origin('https://hub.example:8443'),'https://hub.example:8443');
  await assert.rejects(transport.hubRequest('https://hub.example','/api/info',{token:'inert'}),/TLS identity/);
  await assert.rejects(transport.hubRequest('https://hub.example','//different.test/api/info'),/destination/);
  await assert.rejects(transport.readBytes(Readable.from([Buffer.alloc(20),Buffer.alloc(20)]),25),/too large/);
  assert.equal((await transport.readBytes(Readable.from([Buffer.from('ok')]),2)).toString(),'ok');
});

function loadModule(name, overrides, globals = {}) {
  const { createRequire } = require('node:module');
  const filename=path.join(root,name), localRequire=createRequire(filename), exported={exports:{}};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),{ ...globals, module:exported,
    require:id=>Object.hasOwn(overrides,id)?overrides[id]:localRequire(id), Buffer, console, URL, AbortSignal, setTimeout,clearTimeout,setInterval,clearInterval
  },{filename});
  return exported.exports;
}
test('Windows update checks cannot reopen the committed file; manual and automatic installs share verification',async t=>{
  const dir=temp(t), keys=crypto.generateKeyPairSync('ed25519');
  let payload=Buffer.from('inert test bytes'), served=payload, manifest, requests=0, launch=null;
  const counterFetch=async url=>{
    requests++;
    return url.includes('/api/update/') ? new Response(JSON.stringify(manifest)) : new Response(served);
  };
  const {Updater,signedPayload}=loadModule('updater.js',{'child_process':{execFile:(exe,args)=>{launch=args;}}},{process:{platform:'win32',pid:12345,execPath:'inert.exe'},fetch:counterFetch});
  function sign(v,b) {
    manifest={platform:'windows',version:v,file:'same-name.exe',size:b.length,sha256:crypto.createHash('sha256').update(b).digest('hex')};
    manifest.signature=crypto.sign(null,Buffer.from(signedPayload(manifest)),keys.privateKey).toString('base64');
  }
  sign('9.0.0',payload);
  let auto=false;
  const u=new Updater({app:{getVersion:()=> '1.0.0'},dir,publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'}),
    canInstall:()=>auto,manualDownload:()=>true,isBusy:()=>true,isVisible:()=>true,hubUrl:()=> 'https://unused.invalid',log:()=>{}});
  t.after(()=>u.stop());
  await u.check();const first=u.readyFile;
  assert.equal(u.status.state,'ready');assert.equal(u.maybeInstall(),false);assert.deepEqual(fs.readFileSync(first),payload);
  sign('9.1.0',payload);served=Buffer.from('wrong bytes');
  await u.check();assert.equal(u.readyFile,first);assert.deepEqual(fs.readFileSync(first),payload);
  served=payload;await u.check();const ready=u.readyFile;assert.notEqual(ready,first);
  assert.ok(!fs.existsSync(first));assert.ok(!fs.readdirSync(dir).some(f=>f.endsWith('.part')));
  auto=true;assert.equal(u.maybeInstall(),false);auto=false;
  assert.equal(u.maybeInstall(true),true);const atLaunch=requests;
  assert.equal(u.status.state,'installing');await Promise.all([u.check(),u.check()]);
  assert.equal(requests,atLaunch);assert.deepEqual(fs.readFileSync(ready),payload);
  const encoded=launch.at(-1).match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)[1];
  const helper=Buffer.from(encoded,'base64').toString('utf16le');
  assert.ok(helper.includes(manifest.sha256));assert.match(helper,/\[IO\.File\]::Open\(\$file, 'Open', 'Read', 'Read'\)/);
  assert.ok(helper.indexOf('ComputeHash')<helper.indexOf('Start-Process -FilePath $file'));
  assert.ok(helper.indexOf('$handle.Dispose()')>helper.indexOf('Start-Process -FilePath $file'));
  if(process.platform==='win32'){
    const cp=require('node:child_process');
    // Run the exact helper verification statements with harmless data and no executable launch.
    const firstLine=helper.indexOf('$file ='), lastLine=helper.indexOf('  $p = Start-Process');
    const verify=helper.slice(firstLine,lastLine)+"  'verified'\n} catch { exit 7 } finally { if ($handle) {$handle.Dispose()} }";
    const run=()=>cp.spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(verify,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8'});
    assert.equal(run().status,0);fs.writeFileSync(ready,'tampered inert bytes');assert.equal(run().status,7);
  }
});
test('macOS manual opening rechecks the file and refuses modified bytes',async t=>{
  const bytes=Buffer.from('test image'), dir=temp(t), keys=crypto.generateKeyPairSync('ed25519');
  let manifest;
  const {Updater,signedPayload}=loadModule('updater.js',{}, {process:{platform:'darwin'},fetch:async url=>url.includes('/api/update/')?new Response(JSON.stringify(manifest)):new Response(bytes)});
  manifest={platform:'mac',file:'image.dmg',version:'2.0.0',size:bytes.length,sha256:crypto.hash('sha256',bytes)};
  manifest.signature=crypto.sign(null,Buffer.from(signedPayload(manifest)),keys.privateKey).toString('base64');
  const u=new Updater({app:{getVersion:()=> '1.0.0'},dir,hubUrl:()=> 'https://unused.invalid',publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'}),canInstall:()=>false,manualDownload:()=>true});
  await u.check();assert.equal(u.status.state,'ready-download');
  let opened=0;await u.openManual(()=>{opened++;});fs.writeFileSync(u.readyFile,'changed');
  await assert.rejects(u.openManual(()=>{opened++;}),/integrity/);assert.equal(opened,1);
});
test('Tailscale fresh reads coalesce simultaneous CLI launches and enforce a cooldown',async()=>{
  let calls=0;
  const mod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    calls++;setImmediate(()=>cb(null,JSON.stringify(args.includes('serve')?{}:{BackendState:'Running',Self:{DNSName:'studio.tail.ts.net.'}}),''));
  }}},{process:{platform:'linux',env:{}}});
  await Promise.all(Array.from({length:40},()=>mod.status(7777,{fresh:true})));
  assert.equal(calls,2);await mod.status(7777,{fresh:true});assert.equal(calls,2);
  const operations=Array.from({length:25},()=>mod.setHttps(7777,true));
  assert.equal((await mod.setHttps(7777,false)).ok,false);
  await Promise.all(operations);assert.equal(calls,5);
});
test('Tailscale rotation proofs fetch only the local public certificate and bound CLI work',async()=>{
  const commands=[];
  const mod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    commands.push(Array.from(args));setImmediate(()=>cb(null,'public certificate',''));
  }}},{process:{platform:'linux',env:{}}});
  const host='machine.tail0000.ts.net';
  assert.equal(await mod.publicCertificate('--another-flag.ts.net'),null);
  assert.equal(await mod.publicCertificate('elsewhere.test'),null);
  const responses=await Promise.all(Array.from({length:20},()=>mod.publicCertificate(host)));
  assert(responses.every(r=>r==='public certificate'));
  assert.deepEqual(commands,[['cert','--cert-file=-',host]]);
  assert.equal(await mod.publicCertificate(host),null);
});

test('desktop continuity is HTTPS-only, origin-bound and revoked with its enrollment',async t=>{
  const {desktopKey,credentialDigest,mac}=require('../../desktop-identity');
  const {h,call,invite}=await fixture(t);
  const pair=async id=>(await call('/api/pair',{remote:true,method:'POST',key:await invite('desktop',id)})).json();
  const old=await pair();
  assert.equal((await call('/api/report',{method:'POST',key:old.agent,body:{id:old.id}})).status,200);
  function challenge(e,origin='https://hub.test') {
    const key=desktopKey(credentialDigest(e.agent),credentialDigest(e.client)),nonce=crypto.randomBytes(32).toString('base64url');
    return {nonce,lookup:mac(key,'lookup'),challenge:mac(key,'desktop',origin,nonce)};
  }
  const proof=(body,remote=true)=>call('/api/desktop/tls-proof',{remote,method:'POST',body});
  assert.equal((await proof(challenge(old),false)).status,403);
  assert.equal((await proof(challenge(old,'https://other.test'))).status,403);
  // An authorized request still cannot get a proof without a trusted TLS source.
  assert.equal((await proof(challenge(old))).status,503);
  const replacement=await pair(old.id);
  assert.equal((await proof(challenge(old))).status,403);
  assert.equal((await proof(challenge(replacement))).status,503);
  assert.equal((await call('/api/devices/'+old.id,{method:'DELETE',key:h.localKey})).status,200);
  assert.equal((await proof(challenge(replacement))).status,403);
});
test('cleartext claims and forwarded public addresses cannot enable remote enrollment',async t=>{
  const {call,invite}=await fixture(t);const ticket=await invite('desktop');
  for (const headers of [{'X-Forwarded-Proto':'http'},{'X-Forwarded-For':'203.0.113.1'},{Host:'other.test'}])
    assert.ok((await call('/api/pair',{method:'POST',key:ticket,remote:true,headers})).status>=400);
  assert.equal((await call('/api/pair',{method:'POST',key:ticket,remote:true})).status,200);
});
test('a slow download peer cannot reserve the entire pool',async t=>{
  const {call,h,dataDir}=await fixture(t);const file=path.join(dataDir,'downloads','fixture.exe');
  const fd=fs.openSync(file,'w');fs.ftruncateSync(fd,32*1024*1024);fs.closeSync(fd);
  const held=[], streams=[], createReadStream=fs.createReadStream;
  t.mock.method(fs,'createReadStream',(...args)=>{const stream=createReadStream(...args);streams.push(stream);return stream;});
  try {
    for(let i=0;i<2;i++) held.push(await new Promise((a,b)=>{
      const req=http.get({host:'127.0.0.1',port:h.port,path:'/download/fixture.exe'},res=>{res.pause();a(res);});req.on('error',b);
    }));
    assert.equal((await call('/download/fixture.exe')).status,429);
    const ok=await new Promise((a,b)=>{const req=http.get({host:'127.0.0.1',port:h.port,path:'/download/fixture.exe',headers:{Host:'hub.test','X-Forwarded-Proto':'https','X-Forwarded-For':'192.168.1.34'}},res=>{a(res.statusCode);res.destroy();});req.on('error',b);});
    assert.equal(ok,200);
  } finally {for(const res of held)res.destroy();}
  await Promise.all(streams.map(stream=>stream.closed?Promise.resolve():new Promise(ok=>stream.once('close',ok))));
  assert.ok(streams.every(stream=>stream.fd === null));
});

async function testCertificates(dir, hosts, trusted) {
  const execFile=require('node:util').promisify(require('node:child_process').execFile);
  const windowsSSL=path.join(process.env.ProgramFiles||'C:/Program Files','Git','usr','bin','openssl.exe');
  const openssl=process.platform==='win32' && fs.existsSync(windowsSSL)?windowsSSL:'openssl';
  const certs=[];
  const config=path.join(dir,'openssl.cnf');
  for(const [i, san] of hosts.entries()){
    fs.writeFileSync(config,'[req]\ndistinguished_name = dn\nx509_extensions = test\nprompt = no\n[dn]\nCN = test\n[test]\nsubjectAltName = '+san+'\nbasicConstraints = critical,CA:TRUE\n');
    const key=path.join(dir,i+'.key'),cert=path.join(dir,i+'.crt');
    await execFile(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,'-subj','/CN=synthetic-hub-'+i,'-keyout',key,'-out',cert],{windowsHide:true});
    certs.push({key:fs.readFileSync(key),cert:fs.readFileSync(cert)});
  }
  const ca=path.join(dir,'trusted.pem');fs.writeFileSync(ca,Buffer.concat(trusted.map(i=>certs[i].cert)));
  return {certs,ca};
}

test('paired desktops recover from TLS rotation without releasing credentials to an impostor',async t=>{
  const execFile=require('node:util').promisify(require('node:child_process').execFile);
  const dir=temp(t), ip='IP:127.0.0.1';
  const {ca}=await testCertificates(dir,[ip,ip,ip,ip,'DNS:wrong.test'],[0,1,2,4]);
  await execFile(process.execPath,[path.join(__dirname,'desktop-rotation.cjs'),dir],{
    env:{...process.env,NODE_EXTRA_CA_CERTS:ca},windowsHide:true,timeout:45000
  });
});

test('real TLS sends credentials only on the enrolled connection and rejects redirects',async t=>{
  const https=require('node:https'),execFile=require('node:util').promisify(require('node:child_process').execFile);
  const dir=temp(t), {certs,ca}=await testCertificates(dir,['IP:127.0.0.1','IP:127.0.0.1'],[0,1]);
  let accepted=0,wrongPeer=0,redirected=0,changed=false;
  const tlsServer=https.createServer(certs[0],(req,res)=>{
    if(req.url==='/redirect'){res.writeHead(302,{Location:'/redirected'});res.end();return;}
    if(req.url==='/redirected')redirected++;
    if(req.headers.authorization){if(changed)wrongPeer++;else accepted++;}
    res.setHeader('Content-Type','application/json');res.end('{"ok":true}');
    if(req.url==='/rotate'){changed=true;tlsServer.setSecureContext(certs[1]);}
  });
  await new Promise(ok=>tlsServer.listen(0,'127.0.0.1',ok));
  try{
    const base='https://127.0.0.1:'+tlsServer.address().port;
    const code=[
      "const assert=require('node:assert/strict'), t=require(process.argv[1]), base=process.argv[2];",
      "(async()=>{const probe=await t.hubJson(base,'/info');assert.ok(probe.pin);",
      "await assert.rejects(t.hubJson(base,'/redirect'),/redirect/);",
      "await t.hubJson(base,'/rotate',{token:'synthetic-only',pin:probe.pin});",
      "await assert.rejects(t.hubJson(base,'/after',{token:'synthetic-only',pin:probe.pin}),/identity changed/);",
      "})().catch(e=>{console.error(e.message);process.exitCode=1});"
    ].join('\n');
    await execFile(process.execPath,['-e',code,path.join(root,'transport.js'),base],{env:{...process.env,NODE_EXTRA_CA_CERTS:ca},windowsHide:true});
    assert.equal(accepted,1);assert.equal(wrongPeer,0);assert.equal(redirected,0);
  }finally{tlsServer.closeAllConnections();await new Promise(ok=>tlsServer.close(ok));}
  // Exercise the real hub listener and enrollment, with a private test CA and a local-only fixture.
  const reservation=net.createServer();await new Promise(ok=>reservation.listen(0,'127.0.0.1',ok));
  const tlsPort=reservation.address().port;await new Promise(ok=>reservation.close(ok));
  const dest='https://127.0.0.1:'+tlsPort;
  const {invite,call,h}=await fixture(t,{publicUrl:dest,tlsOptions:certs[0]});
  const enrollment=await invite('desktop',null,dest);
  const client=[
    "const t=require(process.argv[1]),base=process.argv[2],assert=require('node:assert/strict');",
    "(async()=>{const {pin}=await t.hubJson(base,'/api/info');",
    "const {json:e}=await t.hubJson(base,'/api/pair',{method:'POST',pin,token:process.env.TEST_INVITE});",
    "assert.ok(e.id && e.agent && e.client); await t.hubJson(base,'/api/report',{pin,token:e.agent,method:'POST',body:JSON.stringify({id:e.id,hostname:'tls-fixture'})});",
    "const d=await t.hubJson(base,'/api/devices',{pin,token:e.client});assert.equal(d.json[0].hostname,'tls-fixture');",
    "})().catch(e=>{console.error(e.message);process.exitCode=1});"
  ].join('\n');
  await execFile(process.execPath,['-e',client,path.join(root,'transport.js'),dest],{env:{...process.env,NODE_EXTRA_CA_CERTS:ca,TEST_INVITE:enrollment},windowsHide:true});
  assert.equal((await call('/api/devices',{key:h.localKey}).then(r=>r.json())).length,1);
});
test('SSE snapshots preserve device history and an over-budget socket is evicted',async t=>{
  const {h}=await fixture(t);
  h.seedReport({id:'demo',hostname:'Demo',cpu:{usage:14}});
  let stream;
  const write=http.ServerResponse.prototype.write;
  t.mock.method(http.ServerResponse.prototype,'write',function(...args){
    if(this.getHeader('Content-Type')==='text/event-stream' || String(args[0]).startsWith('data: {"type":"snapshot"'))stream=this;
    return write.apply(this,args);
  });
  const received=await new Promise((ok,no)=>{
    const req=http.get({host:'127.0.0.1',port:h.port,path:'/api/stream',headers:{Authorization:'Bearer '+h.localKey}},res=>{
      let frame='';res.on('data',c=>{frame+=c;if(frame.includes('\n\n')){res.pause();ok({frame,res});}});
    });req.on('error',no);
  });
  try{
    const snapshot=JSON.parse(received.frame.split('\n\n')[0].slice(6));
    assert.equal(snapshot.devices[0].id,'demo');assert.equal(snapshot.devices[0].history.length,1);
    Object.defineProperty(stream,'writableLength',{get:()=>512*1024});
    h.seedReport({id:'demo',hostname:'again'});assert.equal(stream.destroyed,true);
  }finally{received.res.destroy();}
});
test('authenticated body readers have a per-peer admission ceiling',async t=>{
  const {h,call}=await fixture(t),held=[];
  try{
    for(let i=0;i<4;i++){
      const req=http.request({host:'127.0.0.1',port:h.port,path:'/api/energy/settings',method:'PUT',headers:{Authorization:'Bearer '+h.localKey,'Content-Length':50000}});
      req.on('error',()=>{});held.push(req);req.write('{');await new Promise(ok=>req.socket?ok():req.once('socket',ok));
    }
    await new Promise(ok=>setTimeout(ok,30));
    assert.equal((await call('/api/energy/settings',{method:'PUT',key:h.localKey,body:{}})).status,429);
  }finally{for(const req of held)req.destroy();}
});

test('shared sessions cannot mint credentials and rotating a device revokes its descendants',async t=>{
  const {h,call,invite,base}=await fixture(t);
  const browser=await call('/api/session',{key:await invite('browser',null,base),method:'POST'}).then(r=>r.json());
  for(const kind of ['browser','agent','desktop']){
    assert.equal((await call('/api/invites',{key:browser.token,method:'POST',body:{kind,origin:'https://hub.test'}})).status,403);
  }
  const first=await call('/api/pair',{key:await invite('desktop'),remote:true,method:'POST'}).then(r=>r.json());
  await call('/api/report',{key:first.agent,body:{id:first.id,hostname:'One'},method:'POST'});
  assert.equal((await call('/api/invites',{key:first.client,method:'POST',body:{kind:'desktop',origin:'https://hub.test'}})).status,403);
  const phone=await call('/api/invites',{key:first.client,method:'POST',body:{kind:'browser',origin:'https://hub.test'}}).then(r=>r.json());
  const child=await call('/api/session',{key:phone.code,remote:true,method:'POST'}).then(r=>r.json());
  const replacementA=await invite('desktop',first.id),replacementB=await invite('desktop',first.id);
  assert.equal((await call('/api/pair',{key:replacementA,remote:true,method:'POST'})).status,200);
  assert.equal((await call('/api/pair',{key:replacementB,remote:true,method:'POST'})).status,403);
  assert.equal((await call('/api/devices',{key:child.token})).status,401);
  assert.equal((await call('/api/sessions/revoke',{key:h.localKey,method:'POST'})).status,200);
  assert.equal((await call('/api/devices',{key:browser.token})).status,401);
});
test('headless operator bootstrap stays inside a private, instance-bound mailbox',async t=>{
  const {call,h,dataDir}=await fixture(t,{headlessInvites:true});
  const ticket=()=>new URLSearchParams(new URL(localOperatorLink(dataDir,h.port)).hash.slice(1)).get('join');
  const prior=ticket(), current=ticket();
  assert.equal((await call('/api/session',{method:'POST',key:prior})).status,403);
  assert.equal((await call('/api/session',{method:'POST',key:current,remote:true})).status,403);
  const op=await call('/api/session',{method:'POST',key:current}).then(r=>r.json());
  assert.equal((await call('/api/session',{method:'POST',key:current})).status,403);
  assert.equal((await call('/api/devices',{key:op.token,remote:true})).status,401);
  assert.equal((await call('/api/invites',{method:'POST',key:op.token,body:{kind:'desktop',origin:'https://hub.test'}})).status,200);
  const pending=ticket();
  assert.equal((await call('/api/sessions/revoke',{method:'POST',key:op.token})).status,200);
  assert.equal((await call('/api/session',{method:'POST',key:pending})).status,403);
  assert.ok(!fs.readFileSync(path.join(dataDir,'local-invites-'+h.port,'pending.json'),'utf8').includes(h.localKey));
});

test('shell report dispatch keeps credentials outside argv and report bytes on all paths',()=>{
  const cp=require('node:child_process');
  const bash=process.platform==='win32'?path.join(process.env.ProgramFiles,'Git/bin/bash.exe'):'bash';
  for(const name of ['agent.sh','agent-macos.sh']){
    const source=fs.readFileSync(path.join(root,'agent',name),'utf8').replace(/\r/g,'');
    const start=source.lastIndexOf('  if [ "$DM_REPORT_PIPE" = 1 ]; then');
    const dispatch=source.slice(start,source.indexOf('\n  fi',start)+5);
    assert.ok(start>0);assert.ok(!source.match(/BODY=.*\\"token\\"/));
    const token=crypto.randomBytes(32).toString('base64url'),body='{"id":"inert","hostname":"example"}';
    const script=[
      'curl() { case "$*" in *"$TOKEN"*) return 91;; esac; IFS= read -r header <&3; test "$header" = "Authorization: Bearer $TOKEN" || return 92; test "$(cat)" = "$BODY" || return 93; }',
      dispatch
    ].join('\n');
    const env={...process.env,TOKEN:token,HUB:'https://unused.invalid',BODY:body,DM_REPORT_PIPE:'0'};
    const result=cp.spawnSync(bash,['-c',script],{env,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
    const piped=cp.spawnSync(bash,['-c',dispatch],{env:{...env,DM_REPORT_PIPE:'1'},encoding:'utf8',windowsHide:true});
    assert.equal(piped.stdout.trim(),body);
  }
});
test('server package enrollment is HTTPS-only, single use and bound to the agent role',async t=>{
  const {call,invite}=await fixture(t);
  const enroll=(key,remote=true)=>call('/api/agent/enroll',{method:'POST',key,remote});
  assert.equal((await enroll(await invite('desktop'))).status,403);
  const code=await invite('agent');
  assert.equal((await enroll(code,false)).status,403);
  const reply=await enroll(code);
  assert.equal(reply.status,200);
  const [id,agent,...rest]=(await reply.text()).trimEnd().split('\n');
  assert.ok(require('../../security').isValidId(id)); assert.ok(validKey(agent)); assert.equal(rest.length,0);
  assert.equal((await enroll(code)).status,403);
  assert.equal((await call('/api/report',{method:'POST',key:agent,body:{id,hostname:'prox'}})).status,200);
  assert.equal((await call('/api/devices',{key:agent})).status,401);
});

test('the hub serves a well-formed agent package with executable scripts and LF endings',async t=>{
  const {call}=await fixture(t);
  const res=await call('/device-monitor-agent.deb');
  assert.equal(res.status,200);
  const deb=Buffer.from(await res.arrayBuffer());
  assert.equal(deb.subarray(0,8).toString(),'!<arch>\n');
  const members={};
  for(let at=8;at<deb.length;){
    const name=deb.toString('latin1',at,at+16).trim(),size=Number(deb.toString('latin1',at+48,at+58));
    assert.equal(deb.toString('latin1',at+58,at+60),'`\n');
    members[name]=deb.subarray(at+60,at+60+size); at+=60+size+size%2;
  }
  assert.deepEqual(Object.keys(members),['debian-binary','control.tar.gz','data.tar.gz']);
  assert.equal(members['debian-binary'].toString(),'2.0\n');
  function untar(gz){
    const tar=zlib.gunzipSync(gz),files={};
    for(let at=0;tar[at];){
      const field=(from,to)=>tar.toString('latin1',at+from,at+to).replace(/\0.*$/s,'');
      const size=parseInt(field(124,136),8),stored=tar.subarray(at,at+148).reduce((a,b)=>a+b,0)+32*8+tar.subarray(at+156,at+512).reduce((a,b)=>a+b,0);
      assert.equal(parseInt(field(148,156),8),stored);
      files[field(0,100)]={mode:parseInt(field(100,108),8),data:tar.subarray(at+512,at+512+size)};
      at+=512+Math.ceil(size/512)*512;
    }
    return files;
  }
  const control=untar(members['control.tar.gz']),data=untar(members['data.tar.gz']);
  assert.match(control['./control'].data.toString(),new RegExp('^Package: device-monitor-agent\\nVersion: '+require('../../package.json').version.replace(/\./g,'\\.')+'\\n','m'));
  assert.ok(control['./control'].data.toString().endsWith('\n'));
  for(const [name,mode] of [['./usr/lib/device-monitor/agent.sh',0o755],['./usr/lib/device-monitor/taskmap.py',0o644],['./usr/sbin/device-monitor-enroll',0o755],['./usr/lib/systemd/system/device-monitor-agent.service',0o644]]){
    assert.equal(data[name].mode,mode,name); assert.ok(!data[name].data.includes('\r'),name);
  }
  for(const name of ['./postinst','./prerm','./postrm']){
    assert.equal(control[name].mode,0o755,name); assert.ok(!control[name].data.includes('\r'),name);
  }
});

test('network totals skip virtual interfaces on a hypervisor and keep them in a container',t=>{
  const cp=require('node:child_process');
  const bash=process.platform==='win32'?path.join(process.env.ProgramFiles,'Git/bin/bash.exe'):'bash';
  const dir=temp(t),posix=dir.replace(/\\/g,'/').replace(/^([A-Za-z]):/,(_,d)=>'/'+d.toLowerCase());
  const source=fs.readFileSync(path.join(root,'agent','agent.sh'),'utf8').replace(/\r/g,'');
  const fn=/read_net\(\) \{.*?\n\}\n/s.exec(source)[0].replaceAll('/sys/class/net',posix+'/net').replaceAll('/proc/net/dev',posix+'/dev');
  const row=(n,rx,tx)=>`${n.padStart(6)}:${String(rx).padStart(8)}       1    0    0    0     0          0         0 ${String(tx).padStart(8)}       1    0    0    0     0       0          0\n`;
  fs.writeFileSync(path.join(dir,'dev'),'Inter-|   Receive\n face |bytes\n'+row('lo',1,1)+row('nic0',100,200)+row('vmbr0',100,200)+row('veth100i0',50,60)+row('wlp3s0',7,9));
  const read=()=>cp.spawnSync(bash,['-c',fn+'read_net'],{encoding:'utf8',windowsHide:true}).stdout.trim();
  for(const n of ['nic0','vmbr0','veth100i0','wlp3s0']) fs.mkdirSync(path.join(dir,'net',n),{recursive:true});
  assert.equal(read(),'257 469');
  for(const n of ['nic0','wlp3s0']) fs.mkdirSync(path.join(dir,'net',n,'device'));
  assert.equal(read(),'107 209');
});

test('case-distinct legacy files keep their own untagged rows on case-sensitive storage',t=>{
  const dir=temp(t),location=path.join(dir,'history');fs.mkdirSync(location);
  const minute=Math.floor(Date.now()/60000)*60000;
  fs.writeFileSync(path.join(location,'Rack.ndjson'),JSON.stringify({t:minute,cpu:12})+'\n');
  const sensitive=!fs.existsSync(path.join(location,'rack.ndjson'));
  if(sensitive)fs.writeFileSync(path.join(location,'rack.ndjson'),JSON.stringify({t:minute,cpu:55})+'\n');
  const h=new HistoryStore(dir,['Rack','rack']);
  if(sensitive){assert.equal(h.minutes.get('Rack')[0].cpu,12);assert.equal(h.minutes.get('rack')[0].cpu,55);}
  else{assert.ok(fs.existsSync(path.join(location,'Rack.ndjson.unassigned')));}
});
test('brief reporting gaps keep a device online, and it recovers after an outage', async t => {
  const { h, call } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const report = () => h.seedReport({ id: 'slow-pc' });
  async function online() {
    const response = await call('/api/devices', { key: h.localKey });
    assert.equal(response.status, 200);
    const [device] = await response.json();
    return device.online;
  }

  report();
  now += 19000;
  assert.equal(await online(), true);
  report();
  now += 29999;
  assert.equal(await online(), true);
  now += 1;
  assert.equal(await online(), false);
  report();
  assert.equal(await online(), true);
});

test('a healthy stream can receive a legitimate event larger than the backlog budget',async t=>{
  const {h}=await fixture(t);
  const peer=await new Promise((ok,no)=>http.get({host:'127.0.0.1',port:h.port,path:'/api/stream',headers:{Authorization:'Bearer '+h.localKey}},ok).on('error',no));
  const data=new Promise((ok,no)=>{let pending='';peer.setEncoding('utf8');peer.on('error',no);peer.on('data',c=>{pending+=c;
    let end;while((end=pending.indexOf('\n\n'))>=0){const msg=JSON.parse(pending.slice(6,end));pending=pending.slice(end+2);if(msg.type==='report')ok(msg);}
  });});
  const text='界'.repeat(200);
  try{
    h.seedReport({id:'wide',temps:Array(256).fill({name:text,parent:text,value:42}),fans:Array(64).fill({name:text,rpm:500}),disks:Array(64).fill({name:text,label:text,total:1}),
      ai:Array(8).fill({app:text,models:Array(16).fill({name:text,kind:text,size:1})})});
    const event=await data;assert.ok(Buffer.byteLength(JSON.stringify(event))>256*1024);assert.equal(event.id,'wide');
  }finally{peer.destroy();}
});
test('revocation while a body is arriving prevents the pending settings mutation',async t=>{
  const {h,call,invite,base}=await fixture(t);
  const {token}=await call('/api/session',{method:'POST',key:await invite('browser',null,base)}).then(r=>r.json());
  const payload=JSON.stringify({region:'custom',currency:'USD',rate:10});
  let req;
  const result=new Promise((ok,no)=>{req=http.request({host:'127.0.0.1',port:h.port,path:'/api/energy/settings',method:'PUT',
    headers:{Authorization:'Bearer '+token,'Content-Length':Buffer.byteLength(payload)}},r=>{r.resume();ok(r.statusCode);});req.on('error',no);req.write(payload.slice(0,-1));});
  await new Promise(ok=>setTimeout(ok,20));
  await call('/api/sessions/revoke',{method:'POST',key:h.localKey});
  req.end(payload.slice(-1));assert.equal(await result,401);
  assert.equal(await call('/api/energy/settings',{key:h.localKey}).then(r=>r.json()),null);
});

test('updater startup tolerates a locked prior installer and source builds offer no dead action',async t=>{
  const dir=temp(t);fs.writeFileSync(path.join(dir,'dm-abcd.exe'),'inert');
  const mockFs=Object.create(fs);
  mockFs.rmSync=()=>{throw Object.assign(Error('in use'),{code:'EBUSY'});};
  const keys=crypto.generateKeyPairSync('ed25519');
  let m;
  const {Updater,signedPayload}=loadModule('updater.js',{fs:mockFs},{process:{platform:'win32'},fetch:async()=>new Response(JSON.stringify(m))});
  const data=Buffer.from('inert');
  m={platform:'windows',version:'2.0.0',file:'fixture.exe',size:data.length,sha256:crypto.hash('sha256',data)};
  m.signature=crypto.sign(null,Buffer.from(signedPayload(m)),keys.privateKey).toString('base64');
  const updater=new Updater({app:{getVersion:()=> '1.0.0'},hubUrl:()=> 'https://unused.invalid',dir,publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'}),canInstall:()=>false,manualDownload:()=>false,log:()=>{}});
  assert.equal((await updater.check()).state,'source-release');assert.equal(updater.readyFile,undefined);
});

test('Tailscale serve never clobbers another service on port 443 and picks a free HTTPS port',async()=>{
  const commands=[];
  let servedOn7777=false;
  const mod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    commands.push(Array.from(args));
    if(args[0]==='status'){
      return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'nSelf1',UserID:42,DNSName:'studio.tail.ts.net.',TailscaleIPs:['100.64.0.1']},User:{'42':{LoginName:'me@example.com'}},Peer:{}}),''));
    }
    if(args[0]==='serve' && args[1]==='status'){
      const web={'studio.tail.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:7788'}}}};
      if(servedOn7777) web['studio.tail.ts.net:7777']={Handlers:{'/':{Proxy:'http://127.0.0.1:7777'}}};
      return setImmediate(()=>cb(null,JSON.stringify({Web:web}),''));
    }
    if(args[0]==='serve' && args[1]==='--bg'){
      if(args.includes('--https=7777')) servedOn7777=true;
      return setImmediate(()=>cb(null,'',''));
    }
    if(args[0]==='serve' && args.includes('off')){
      if(args.includes('--https=7777')) servedOn7777=false;
      return setImmediate(()=>cb(null,'',''));
    }
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'darwin',env:{}}});

  const st0=await mod.status(7777,{fresh:true});
  assert.equal(st0.httpsUrl,null);
  assert.equal(st0.port443Occupied,true);
  // Turning off while not serving must NOT touch port 443 owned by another service.
  const off0=await mod.setHttps(7777,false);
  assert.equal(off0.ok,true);
  assert.ok(!commands.some(c=>c.includes('--https=443')));

  const mod2=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    commands.push(Array.from(args));
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'nSelf1',UserID:42,DNSName:'studio.tail.ts.net.',TailscaleIPs:['100.64.0.1']},User:{'42':{LoginName:'me@example.com'}},Peer:{}}),''));
    if(args[0]==='serve' && args[1]==='status'){
      const web={'studio.tail.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:7788'}}}};
      if(servedOn7777) web['studio.tail.ts.net:7777']={Handlers:{'/':{Proxy:'http://127.0.0.1:7777'}}};
      return setImmediate(()=>cb(null,JSON.stringify({Web:web}),''));
    }
    if(args[0]==='serve' && args[1]==='--bg'){
      assert.ok(args.includes('--https=7777'),'must use dedicated HTTPS port when 443 is busy');
      servedOn7777=true;
      return setImmediate(()=>cb(null,'',''));
    }
    if(args[0]==='serve' && args.includes('off')){
      assert.ok(args.includes('--https=7777'),'must only turn off its own HTTPS port');
      servedOn7777=false;
      return setImmediate(()=>cb(null,'',''));
    }
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'darwin',env:{}}});
  await mod2.status(7777,{fresh:true});
  const on=await mod2.setHttps(7777,true);
  assert.equal(on.ok,true);
  assert.equal(on.status.httpsUrl,'https://studio.tail.ts.net:7777');
  assert.equal(on.status.httpsPort,7777);
});

test('Tailscale peer verification and hub discovery enforce same-account untagged identity',async()=>{
  const peers={
    a:{ID:'nPeerGood',UserID:42,HostName:'Mac Studio',DNSName:'studio.tail.ts.net.',OS:'macOS',TailscaleIPs:['100.64.0.2'],Online:true},
    b:{ID:'nPeerOther',UserID:99,HostName:'Friend PC',DNSName:'friend.tail.ts.net.',OS:'windows',TailscaleIPs:['100.64.0.3'],Online:true},
    c:{ID:'nPeerTagged',UserID:42,HostName:'Tagged Box',DNSName:'tagged.tail.ts.net.',OS:'linux',TailscaleIPs:['100.64.0.4'],Online:true,Tags:['tag:server']},
    d:{ID:'nPeerOffline',UserID:42,HostName:'Sleeping Mac',DNSName:'sleep.tail.ts.net.',OS:'macOS',TailscaleIPs:['100.64.0.5'],Online:false},
    e:{ID:'nPeerShared',UserID:42,HostName:'Shared Box',DNSName:'shared.tail.ts.net.',OS:'linux',TailscaleIPs:['100.64.0.6'],Online:true,ShareeNode:true},
  };
  const whoisByIp={
    '100.64.0.2':{Node:{StableID:'nPeerGood',User:42,ComputedName:'studio',Name:'studio.tail.ts.net.'},UserProfile:{ID:42,LoginName:'me@example.com'}},
    '100.64.0.3':{Node:{StableID:'nPeerOther',User:99,ComputedName:'friend',Name:'friend.tail.ts.net.'},UserProfile:{ID:99,LoginName:'other@example.com'}},
    '100.64.0.4':{Node:{StableID:'nPeerTagged',User:42,ComputedName:'tagged',Name:'tagged.tail.ts.net.',Tags:['tag:server']},UserProfile:{ID:42,LoginName:'me@example.com'}},
  };
  const mod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'nSelf1',UserID:42,DNSName:'mbp.tail.ts.net.',TailscaleIPs:['100.64.0.1']},User:{'42':{LoginName:'me@example.com'}},Peer:peers}),''));
    if(args[0]==='serve') return setImmediate(()=>cb(null,'{}',''));
    if(args[0]==='whois') return setImmediate(()=>cb(null,JSON.stringify(whoisByIp[args[2]]||{}),''));
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'darwin',env:{}}});

  const probed=[];
  const disc=await mod.discoverHubs(7777,{probe:async url=>{
    probed.push(url);
    if(url==='https://studio.tail.ts.net:7777') return {pin:'pin123',json:{app:'device-monitor',locked:true,tailscaleAutoJoin:true,hostname:'Mac Studio'}};
    throw new Error('no hub');
  }});
  assert.deepEqual(probed,['https://studio.tail.ts.net','https://studio.tail.ts.net:7777']);
  assert.equal(disc.hubs.length,1);
  assert.equal(disc.hubs[0].url,'https://studio.tail.ts.net:7777');
  assert.equal(disc.hubs[0].autoJoin,true);

  const okPeer=await mod.verifyPeer('100.64.0.2','me@example.com',7777);
  assert.equal(okPeer.nodeId,'nPeerGood');
  assert.equal(await mod.verifyPeer('100.64.0.2','other@example.com',7777),null);
  assert.equal(await mod.verifyPeer('100.64.0.3','me@example.com',7777),null);
  assert.equal(await mod.verifyPeer('100.64.0.4','me@example.com',7777),null);
  assert.equal(await mod.verifyPeer('192.168.1.50','me@example.com',7777),null);
});

test('Tailscale same-account pairing and agent install verify peer identity and respect auto-join setting',async t=>{
  let verified=true;
  const mockTs={
    status:async()=>({installed:true,running:true,dnsName:'hub.tail.ts.net',httpsUrl:'https://hub.tail.ts.net:7777',httpsPort:7777,account:'me@example.com',peers:[{id:'nLaptop1',name:'Laptop',dnsName:'laptop.tail.ts.net',os:'macos',ip:'100.64.0.9',ips:['100.64.0.9'],online:true}]}),
    setHttps:async()=>({ok:true,status:{installed:true,running:true,dnsName:'hub.tail.ts.net',httpsUrl:'https://hub.tail.ts.net:7777',httpsPort:7777}}),
    verifyPeer:async(ip,login)=>verified && ip==='100.64.0.9' && login==='me@example.com' ? {nodeId:'nLaptop1',name:'Laptop',dnsName:'laptop.tail.ts.net',ip,login} : null,
    publicCertificate:async()=>null,
  };
  const {h,call}=await fixture(t,{publicUrl:null,tailscaleApi:mockTs});
  const tsHeaders={Host:'hub.tail.ts.net:7777','X-Forwarded-For':'100.64.0.9','X-Forwarded-Proto':'https','Tailscale-User-Login':'me@example.com'};

  // Unauthenticated Tailscale peer discovers auto-join support, non-Tailscale caller stays minimal.
  const infoPeer=await call('/api/info',{headers:tsHeaders}).then(r=>r.json());
  assert.equal(infoPeer.tailscaleAutoJoin,true);
  const infoAnon=await call('/api/info',{headers:{Host:'hub.tail.ts.net:7777','X-Forwarded-For':'192.168.1.10','X-Forwarded-Proto':'https'}}).then(r=>r.json());
  assert.equal(infoAnon.tailscaleAutoJoin,undefined);

  // Spoofed/missing Tailscale headers or multi-hop X-Forwarded-For are refused.
  assert.equal((await call('/api/pair/tailscale',{method:'POST',headers:{Host:'hub.tail.ts.net:7777','X-Forwarded-For':'100.64.0.9','X-Forwarded-Proto':'https'}})).status,403);
  assert.equal((await call('/api/pair/tailscale',{method:'POST',headers:{...tsHeaders,'X-Forwarded-For':'100.64.0.9, 100.64.0.1'}})).status,403);
  assert.equal((await call('/api/pair/tailscale',{method:'POST',headers:{...tsHeaders,'Tailscale-User-Login':'evil@example.com'}})).status,403);

  // Verified Tailscale peer pairs and gets stable device ID + separate agent/client keys.
  const paired=await call('/api/pair/tailscale',{method:'POST',headers:tsHeaders}).then(r=>r.json());
  assert.equal(paired.id,'ts-nLaptop1');
  assert.ok(validKey(paired.client)); assert.ok(validKey(paired.agent));
  assert.equal((await call('/api/devices',{key:paired.client,headers:tsHeaders})).status,200);
  assert.equal((await call('/api/report',{method:'POST',key:paired.agent,headers:tsHeaders,body:{id:paired.id,hostname:'Laptop'}})).status,200);

  // Remote desktop clients cannot change auto-join (403).
  assert.equal((await call('/api/remote/autojoin',{method:'POST',key:paired.client,headers:tsHeaders,body:{enable:false}})).status,403);

  // Tokenless agent install works for verified Tailscale peers and rotates cleanly.
  const scriptRes=await call('/install.sh',{headers:tsHeaders});
  assert.equal(scriptRes.status,200);
  const script=await scriptRes.text();
  assert.ok(script.includes("HUB='https://hub.tail.ts.net:7777'"));
  assert.ok(script.includes("DEVICE_ID='ts-nLaptop1'"));

  // Local hub operator can disable auto-join and immediately block auto-pairing.
  assert.equal((await call('/api/remote/autojoin',{method:'POST',key:h.localKey,body:{enable:false}})).status,200);
  assert.equal((await call('/api/pair/tailscale',{method:'POST',headers:tsHeaders})).status,403);
  assert.equal((await call('/install.sh',{headers:tsHeaders})).status,403);
  await assert.rejects(transport.pairWithTailscale('https://example.com'),/Tailscale HTTPS/);
  await assert.rejects(transport.pairWithTailscale('http://hub.tail.ts.net:7777'),/Tailscale HTTPS/);
});

test('live app summaries are bounded and exclude process arguments and paths', () => {
  const { normalizeReport } = require('../../security');
  const app = { name: 'Editor', cpu: 123, gpu: null, mem: 1024, cmd: 'private', path: '/private', pid: 19 };
  assert.deepEqual(normalizeReport({}).apps, []);
  assert.deepEqual(normalizeReport({apps: [app, null, {name: ''}]}).apps,
    [{name: 'Editor', cpu: 100, gpu: null, mem: 1024}]);
  assert.equal(normalizeReport({apps: Array(10).fill(app)}).apps.length, 3);
});

test('extra tasks accept only known providers and strip session metadata', () => {
  const { normalizeReport } = require('../../security');
  const task = {name:'Codex',task:'Compile',cpu:2,mem:45,sessionId:'private',args:'private'};
  const {otherTasks} = normalizeReport({otherTasks:[{...task,name:'Unknown'},task]});
  assert.deepEqual(otherTasks,[{name:'Codex',task:'Compile',cpu:2,mem:45,gpu:null}]);
  assert.equal(normalizeReport({otherTasks:Array(12).fill(task)}).otherTasks.length,8);
});

test('hub retries incomplete Tailscale discovery and only accepts its verified hostname',async t=>{
  let reads=0;
  const ts=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    assert.equal(opts.env.TAILSCALE_BE_CLI,'1');
    const host='studio.tail.ts.net';
    if(++reads===1) return cb(new Error('timeout'),'','');
    const value=args[0]==='serve'?{Web:{[host+':7777']:{Handlers:{'/':{Proxy:'http://127.0.0.1:7777'}}}}}:
      {BackendState:'Running',Self:{DNSName:host+'.'}};
    cb(null,JSON.stringify(value),'');
  }}},{process:{platform:'darwin',env:{}}});
  const {call}=await fixture(t,{publicUrl:null,tailscaleApi:{status:()=>ts.status(7777),verifyPeer:async()=>null}});
  const check=host=>call('/api/info',{remote:true,headers:{Host:host+':7777'}});
  assert.equal((await check('studio.tail.ts.net')).status,200);
  assert.equal((await check('other.tail.ts.net')).status,421);
});

test('Tailscale setHttps refreshes empty/unavailable status before acting and never touches port 443 blindly',async()=>{
  const commands=[];
  let failStatus=true;
  const mod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    commands.push(Array.from(args));
    if(failStatus) return setImmediate(()=>cb(new Error('offline'),'',''));
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'n1',UserID:1,DNSName:'hub.tail.ts.net.'}}),''));
    if(args[0]==='serve' && args[1]==='status') return setImmediate(()=>cb(null,JSON.stringify({Web:{'hub.tail.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:9999'}}}}}),''));
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'linux',env:{}}});

  // Unavailable status must refuse both enable and disable without invoking `tailscale serve`.
  const onFail=await mod.setHttps(7777,true);
  assert.equal(onFail.ok,false);
  assert.ok(!commands.some(c=>c[0]==='serve'));

  // Empty cache with another service on 443 must probe first and pick 7777 instead of clobbering 443.
  const cmds2=[];
  const mod2=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    cmds2.push(Array.from(args));
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'n1',UserID:1,DNSName:'hub.tail.ts.net.'}}),''));
    if(args[0]==='serve' && args[1]==='status') return setImmediate(()=>cb(null,JSON.stringify({Web:{'hub.tail.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:9999'}}}}}),''));
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'linux',env:{}}});
  const offEmpty=await mod2.setHttps(7777,false);
  assert.equal(offEmpty.ok,true);
  assert.ok(!cmds2.some(c=>c[0]==='serve' && c.includes('off')));
  const mod3=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    cmds2.push(Array.from(args));
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'n1',UserID:1,DNSName:'hub.tail.ts.net.'}}),''));
    if(args[0]==='serve' && args[1]==='status') return setImmediate(()=>cb(null,JSON.stringify({Web:{'hub.tail.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:9999'}}}}}),''));
    setImmediate(()=>cb(null,'',''));
  }}},{process:{platform:'linux',env:{}}});
  await mod3.setHttps(7777,true);
  assert.ok(cmds2.some(c=>c[0]==='serve' && c.includes('--https=7777')));
});

test('Tailscale reports disabled MagicDNS without retrying as unavailable and discovers fallback ports',async()=>{
  let statusCalls=0;
  const noDns=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    if(args[0]==='status') statusCalls++;
    return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',CurrentTailnet:{Name:'t',MagicDNSEnabled:false},Self:{ID:'n1',UserID:1,DNSName:'',TailscaleIPs:['100.64.0.1']}}),''));
  }}},{process:{platform:'linux',env:{}}});
  const st=await noDns.status(7777,{fresh:true});
  assert.equal(st.running,true);
  assert.equal(st.magicDnsEnabled,false);
  assert.equal(statusCalls,1);
  assert.equal((await noDns.setHttps(7777,true)).ok,false);

  const peers={a:{ID:'p1',UserID:42,HostName:'Studio',DNSName:'studio.tail.ts.net.',OS:'macos',TailscaleIPs:['100.64.0.2'],Online:true}};
  const discMod=loadModule('tailscale.js',{fs:{statSync:()=>({isFile:()=>true})},child_process:{execFile:(exe,args,opts,cb)=>{
    if(args[0]==='status') return setImmediate(()=>cb(null,JSON.stringify({BackendState:'Running',Self:{ID:'s1',UserID:42,DNSName:'mac.tail.ts.net.',TailscaleIPs:['100.64.0.1']},User:{'42':{LoginName:'me@example.com'}},Peer:peers}),''));
    return setImmediate(()=>cb(null,'{}',''));
  }}},{process:{platform:'linux',env:{}}});
  const disc=await discMod.discoverHubs(7777,{probe:async url=>{
    if(url==='https://studio.tail.ts.net:8443') return {pin:'p',json:{app:'device-monitor',locked:true,hostname:'Studio'}};
    throw new Error('nope');
  }});
  assert.equal(disc.hubs.length,1);
  assert.equal(disc.hubs[0].url,'https://studio.tail.ts.net:8443');
});

test('overlapping time-of-use energy periods are rejected and adjacent ones succeed',async t=>{
  const {h,call}=await fixture(t);
  const bad=await call('/api/energy/settings',{method:'PUT',key:h.localKey,body:{region:'US',rate:0.15,currency:'USD',tou:[{from:16,to:21,rate:0.4},{from:20,to:22,rate:0.3}]}});
  assert.equal(bad.status,400);
  const ok=await call('/api/energy/settings',{method:'PUT',key:h.localKey,body:{region:'US',rate:0.15,currency:'USD',tou:[{from:16,to:21,rate:0.4},{from:21,to:24,rate:0.25}]}});
  assert.equal(ok.status,200);
});

test('alerts persist dailyCost firing day across restarts and flush pending logs on close',t=>{
  const dir=temp(t);
  let emitted=0;
  const make=()=>new alerts.Alerts({
    dataDir:dir, external:false, broadcast:()=>emitted++,
    devices:()=>[{id:'d1',name:'Box',online:true,lastSeen:Date.now()}],
    costToday:()=>({cost:5,currency:'USD'}),
    hubUrl:()=>'http://127.0.0.1:7777',
  });
  const a1=make();
  a1.update({rules:[{id:'aaaaaaaaaaaa',type:'dailyCost',device:'*',threshold:1,minutes:0,enabled:true}],channels:{desktop:true}});
  a1.checkCost();
  assert.equal(a1.events.length,1);
  a1.close();
  const savedLog=JSON.parse(fs.readFileSync(path.join(dir,'alerts-log.json'),'utf8'));
  assert.equal(savedLog.length,1);
  const a2=make();
  a2.checkCost();
  assert.equal(a2.events.length,1);
  a2.close();
});

test('appearance is chosen per viewer, follows the system only when asked, and starts dark',async t=>{
  const {call}=await fixture(t);
  assert.equal((await call('/theme.js')).status,200);   // the sign-in page needs it too
  const source=fs.readFileSync(path.join(root,'public/theme.js'),'utf8');
  function open({app,stored=null,light=false}) {
    const html={dataset:{}};let changed;
    const system={matches:light,addEventListener:(_,fn)=>{changed=fn;}};
    const ctx={window:{deviceMonitorApp:app},document:{documentElement:html,querySelector:()=>null},localStorage:{getItem:()=>stored},
      matchMedia:()=>system,Event:class{},dispatchEvent(){}};
    vm.runInNewContext(source,ctx);
    return {theme:()=>html.dataset.theme,set:v=>vm.runInNewContext(`appearance.set('${v}')`,ctx),system:on=>{system.matches=on;changed();}};
  }
  assert.equal(open({light:true}).theme(),'dark');
  assert.equal(open({light:true,stored:'nonsense'}).theme(),'dark');
  assert.equal(open({stored:'light'}).theme(),'light');
  assert.equal(open({stored:'dark',app:{prefs:{theme:'light'}}}).theme(),'light');   // the desktop app's own copy wins
  const page=open({stored:'system',light:true});
  assert.equal(page.theme(),'light');page.system(false);assert.equal(page.theme(),'dark');
  page.set('light');assert.equal(page.theme(),'light');page.system(false);assert.equal(page.theme(),'light');
  page.set('system');assert.equal(page.theme(),'dark');
});
test('light theme text and graph colours stay readable',()=>{
  const css=fs.readFileSync(path.join(root,'public/index.html'),'utf8');
  const light=/:root\[data-theme="light"\] \{([^}]*)\}/.exec(css)[1];
  const lum=name=>{
    const hex=new RegExp(`--${name}: #([0-9a-f]{3,6});`).exec(light)[1].replace(/^(.)(.)(.)$/,'$1$1$2$2$3$3');
    const [r,g,b]=[0,2,4].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;
  };
  const ratio=(a,b)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x+0.05)/(y+0.05);};
  const need=(min,names,surfaces)=>{for(const n of names)for(const s of surfaces)assert.ok(ratio(n,s)>=min,`${n} on ${s}: ${ratio(n,s).toFixed(2)}`);};
  need(4.5,['text-primary','text-secondary','text-muted'],['page','surface-1','surface-2','card','panel','inset','grid']);
  need(4.5,['text-label','text-dim','text-task','warning','serious','warm','hot','danger','danger-text','good'],['card','panel']);
  need(4.5,['on-accent'],['accent']);
  need(3,['cpu','gpu','mem'],['card','inset','grid','axis']);
  need(3,['accent','device-5','device-6','device-7','device-8','online'],['card','inset','grid']);
});
