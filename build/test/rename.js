// Run with npx electron build/test/rename.js
const { app, protocol, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const sec = require('../../security');
protocol.registerSchemesAsPrivileged([{ scheme: 'dmapp', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'dm-rename-')));
const read = file => fs.readFileSync(path.join(__dirname, '../../public', file), 'utf8');
const device = { id: 'test-device', name: 'Original', online: false };
const requests = [];
let events;
function send(message) {
  events.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(message) + '\n\n'));
}
app.whenReady().then(async () => {
  protocol.handle('dmapp', async req => {
    const url = new URL(req.url);
    if (url.pathname === '/') {
      const html = sec.htmlWithNonce(read('index.html'));
      return new Response(html.body, { headers: { ...sec.BASE_HEADERS, ...html.headers, 'Content-Type':'text/html; charset=utf-8' } });
    }
    if (['/session.js', '/theme.js'].includes(url.pathname)) return new Response(read(url.pathname), {headers:{'Content-Type':'text/javascript'}});
    if (url.pathname === '/api/stream') return new Response(new ReadableStream({
      start(controller) { events = controller; send({ type: 'snapshot', devices: [device] }); }
    }), {headers:{'Content-Type':'text/event-stream'}});
    if (req.method === 'PATCH') {
      const body = await req.json();
      requests.push([url.pathname, body]);
      if (requests.length === 1) return Response.json({}, {status:503});
      device.name = body.name;
      send({type:'device', device});
      return Response.json(device);
    }
    return Response.json({});
  });
  const win = new BrowserWindow({show:false, webPreferences:{backgroundThrottling:false}});
  await win.loadURL('dmapp://dashboard/');
  const run = code => win.webContents.executeJavaScript(code);
  const wait = async code => {
    for (let i = 0; i < 100; i++) {
      if (await run(code)) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error('Timed out waiting for ' + code);
  };
  await wait('document.querySelector(".off-row") !== null');
  const open = () => run(`document.querySelector('#summary').click();
    document.querySelector('.off-row [data-a=menu]').click();
    document.querySelector('[data-a=rename]').click();
    renameDlg.open && document.activeElement === deviceName && deviceName.value`);
  assert.equal(await open(), 'Original');
  await run('deviceName.value = "discard"; renameCancel.click()');
  assert.equal(await open(), 'Original');
  await run('deviceName.value = "   "; renameSave.click()');
  assert.ok(await run('renameDlg.open && renameError.textContent'));
  assert.equal(requests.length, 0);
  await run('deviceName.value = "  Office  "; renameSave.click()');
  await wait('!renameSave.disabled && renameError.textContent');
  assert.equal(await run('renameDlg.open && deviceName.value'), '  Office  ');
  await run('renameSave.click()');
  await wait('!renameDlg.open && document.querySelector(".off-row b").textContent === "Office"');
  assert.deepEqual(requests, Array(2).fill(['/api/devices/test-device', {name:'Office'}]));
  console.log('Rename passed');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
