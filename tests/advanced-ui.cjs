#!/usr/bin/env node
// Exercise the installed menu and advanced panel lifecycle without a router.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = path.resolve(__dirname, '../packages/luci-app-tailscale-gateway');
const menu = JSON.parse(fs.readFileSync(path.join(root, 'root/usr/share/luci/menu.d/luci-app-tailscale-gateway.json')));
const entries = Object.values(menu).filter(x => x.action.type === 'view').sort((a,b) => a.order - b.order);
const script = entry => path.join(root, 'htdocs/luci-static/resources/view', entry.action.path + '.js');
assert.deepEqual(entries.map(x => x.title), ['概览','设备','访问权限','高级设置']);
entries.forEach(entry => assert.ok(fs.existsSync(script(entry))));
const code = fs.readFileSync(script(entries[3]), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
class Element {
 constructor(tag, attrs = {}, children = []) { this.tag = tag; this.children = children; Object.assign(this, attrs); }
 setAttribute(k,v) { this[k] = v; }
}
const E = (...args) => new Element(...args);
const dom = { content(node, data) { node.children = Array.isArray(data) ? data : [data]; } };

async function setup(hash, loading = {}) {
 const state = { loading, rendered: [], refreshed: [], polls: [], loaded: [] };
 const window = { location: { hash }, history: { replaceState(a,b,key) { window.location.hash = key; } },
  addEventListener(name, fn) { window[name] = fn; } };
 function page(name) {
  return {
   load() { state.loaded.push(name); return state.loading[name] ? state.loading[name]() : Promise.resolve(name); },
   render() {
    assert.equal(this.embedded,true); state.rendered.push(name);
    if (name === 'memory') this.editVersion = 0;
    else this.draftVersion = 0;
    return E('div', {}, [name]);
   },
   refresh() { state.refreshed.push(name); }
  };
 }
 const view = vm.runInNewContext('(function(){' + code + '\n})()', {
  view:{ extend:v=>v }, gateway:{ page }, memory:{ page:()=>page('memory') },
  ui:{ showModal(title, body) { state.modal = body; }, hideModal() { state.modal = null; } },
  poll:{ add(fn) { state.polls.push(fn); } }, L:{ resource:v=>v }, dom, E, window, _:v=>v
 });
 const root = view.render(await view.load());
 return Object.assign(state,{view,window,root});
}
let count=0;
async function test(name,fn) { await fn(); count++; console.log('PASS',name); }
(async () => {
 await test('four menu items resolve and memory deep link loads only its own panel',async () => {
  const {view,loaded,rendered,root} = await setup('#memory');
  const titles = root.children.filter(node=>node.tag==='h2');
  assert.equal(titles.length,1);
  const [brand, name] = titles[0].children;
  assert.equal(brand.class,'tsg-brand'); assert.equal(brand.children[0],'Tailscale 网关');
  assert.equal(name,'高级设置');
  assert.deepEqual(loaded,['memory']); assert.deepEqual(rendered,['memory']);
  assert.equal(view.buttons.memory['aria-pressed'],'true');
  assert.deepEqual(Object.values(view.buttons).map(b=>b.children[0]),['DNS','上联策略','内存保护','诊断与日志']);
 });
 await test('unknown fragments default to DNS and only the active panel polls',async () => {
  const {view,window,polls,rendered,refreshed} = await setup('#constructor');
  await polls[0](); await view.buttons.uplink.click(); await polls[0]();
  assert.equal(window.location.hash,'#uplink');
  window.location.hash='#diagnostics'; await window.hashchange(); await polls[0]();
  assert.deepEqual(rendered,['dns','uplink','diagnostics']);
  assert.deepEqual(refreshed,rendered); assert.equal(polls.length,1);
 });
 await test('cancel retains the draft and explicit discard loads fresh settings',async () => {
  const s = await setup('#dns'), old = s.view.active;
  old.dirty = true; s.window.location.hash='#memory'; await s.window.hashchange();
  assert.equal(s.window.location.hash,'#dns'); s.modal[1].children[0].click();
  assert.equal(s.view.active,old); assert.equal(s.modal,null); assert.deepEqual(s.loaded,['dns']);
  await s.view.buttons.memory.click(); await s.modal[1].children[1].click();
  assert.equal(s.view.current,'memory'); await s.view.buttons.dns.click();
  assert.deepEqual(s.loaded,['dns','memory','dns']); assert.notEqual(s.view.active,old);
 });
 await test('the most recent request wins and stale panels never start watching jobs',async () => {
  const pending = deferred(), s=await setup('#dns',{uplink:()=>pending.promise});
  const slow=s.view.buttons.uplink.click(); await s.view.buttons.diagnostics.click();
  pending.resolve(); await slow;
  assert.equal(s.view.current,'diagnostics'); assert.deepEqual(s.rendered,['dns','diagnostics']);
 });
 await test('new edits while waiting for another panel retain DNS and memory drafts',async () => {
  for (const [key,field] of [['dns','draftVersion'],['memory','editVersion']]) {
   const pending=deferred(), s=await setup('#'+key,{uplink:()=>pending.promise});
   const slow=s.view.buttons.uplink.click(); s.view.active[field]++; s.view.active.dirty=true;
   pending.resolve(); await slow;
   assert.deepEqual(s.rendered,[key]); assert.equal(s.view.active.dirty,true);
  }
 });
 await test('running jobs block tab switches before and after asynchronous loading',async () => {
  const pending=deferred(), s=await setup('#uplink',{memory:()=>pending.promise});
  s.view.active.busy=true; await s.view.buttons.dns.click();
  assert.deepEqual(s.loaded,['uplink']);
  s.view.active.busy=false; const slow=s.view.buttons.memory.click();
  s.view.active.busy=true; pending.resolve(); await slow;
  assert.deepEqual(s.rendered,['uplink']); assert.equal(s.window.location.hash,'#uplink');
 });
 await test('load errors preserve the previous view including unsaved input, and can retry',async () => {
  const s=await setup('#memory',{dns:()=>Promise.reject(new Error('offline'))});
  s.view.active.dirty=true; await s.view.buttons.dns.click(); await s.modal[1].children[1].click();
  assert.equal(s.view.current,'memory'); assert.equal(s.view.active.dirty,true);
  assert.match(JSON.stringify(s.view.feedback),/offline/);
  delete s.loading.dns; await s.view.buttons.dns.click(); await s.modal[1].children[1].click();
  assert.equal(s.view.current,'dns');
 });
 console.log(count+' advanced view assertions passed');
})().catch(error=>{ console.error(error); process.exitCode=1; });
