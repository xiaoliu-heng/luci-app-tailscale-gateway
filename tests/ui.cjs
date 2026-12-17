#!/usr/bin/env node
// Exercise the shipped LuCI controller with deferred RPC responses and real handlers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '../packages/luci-app-tailscale-gateway/htdocs/luci-static/resources/tailscale-gateway');
const version = fs.readdirSync(root).filter(n => n.startsWith('v0_')).sort().at(-1);
const handlers = {};
class Element {
 constructor(tag, attrs = {}, children = []) { this.tag = tag; this.attrs = attrs; this.children = children; this.listeners = {}; Object.assign(this, attrs); }
 setAttribute(k, v) { this.attrs[k] = v; }
 addEventListener(k, fn) { this.listeners[k] = fn; }
 appendChild(child) { this.children.push(child); }
 focus() { this.focused = true; }
 scrollIntoView() {}
}
const E = (tag, attrs, children) => new Element(tag, attrs, children);
const ok = data => ({ ok: true, data });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const context = {
 baseclass: { extend: v => v }, rpc: { declare: ({ method }) => (...args) => handlers[method](...args) },
 ui: { createHandlerFn: (_, fn) => fn, showModal() {}, hideModal() {} },
 dom: { content: (node, content) => { node.children = Array.isArray(content) ? content : [content]; } },
 E, Node: Element, _: s => s, L: { url: s => s }, URL, sessionStorage: { setItem() {}, removeItem() {} },
 setTimeout, Date, console
};
function loadModule(name) {
 return vm.runInNewContext('(function(){' + fs.readFileSync(path.join(root, version, name + '.js'), 'utf8') + '\n})()', context);
}
context.aliases = loadModule('aliases');
context.permissions = loadModule('permissions');
context.summary = loadModule('summary');
const moduleValue = loadModule('ui');
const fresh = () => ({ managed: true, legacy: false, revision: 'r1', interfaces: [], value: { node: { hostname: 'router', autostart: true }, access: { interface: 'tailscale' } } });
function page(kind = 'node', cfg = fresh(), writable = true) {
 const p = moduleValue.page(kind);
 Object.assign(p, { cfg, settings: structuredClone(cfg.value), state: { peers: [] }, writable, dirty: false, busy: false, configBusy: false,
  draftVersion: 0, previewSequence: 0, fields: {}, saved: E('span'), preview: E('div'), jobOutput: E('div'), form: E('div'),
  previewButton: E('button'), reloadButton: E('button'), refresh: async () => {} });
 p.buildForm();
 return p;
}
function policy() {
 const cfg = fresh();
 cfg.interfaces = [{name: 'office'}, {name: 'lab'}, {name: 'tailscale'}];
 cfg.zones = [{name:'inside'}, {name:'wan'}, {name:'tailscale'}];
 Object.assign(cfg.value.node, {advertise_routes: ['192.0.2.0/24'], advertise_exit: false, accept_routes: true});
 Object.assign(cfg.value.access, {zone: 'tailscale', sources: ['office'], targets: ['100.64.0.0/10'],
  lan_enabled: true, subnet_access: true, remote_enabled: true, remote_exclude: [], internet_zones: ['wan'], local_routes: [],
  inbound_rules: [{source:'100.96.0.7/32', via:'lab', target:'192.0.2.10/32'}]});
 return cfg;
}
const officeNet = '192.0.2.0/24', remoteNet = '203.0.113.0/24', pair = officeNet + ' ' + remoteNet;
function sites(saved = [], writable = true) {
 const cfg = policy();
 cfg.value.access.site_pairs = saved;
 const p = page('access', cfg, writable);
 const now = Date.now() / 1000;
 p.runtime = E('div');
 Object.assign(p.state, { checked_at:now, source_networks:{ office:[officeNet, '10.0.0.0/24'], lab:['10.1.0.0/24'] },
  subnets:{ enabled:true, state:'ok', checked_at:now, applied:[remoteNet], rows:[
   {cidr:remoteNet,state:'ready',peers:['peer']},
   {cidr:'10.3.0.0/24',state:'ready',peers:['pending']},
   {cidr:'10.4.0.0/24',state:'excluded',peers:['excluded']}
  ] }
 });
 p.renderRuntime();
 return p;
}
function selectSite(p,local=officeNet,remote=remoteNet) {
 const from = p.fields['site.local'], to = p.fields['site.remote'];
 from.value = local; from.listeners.change();
 to.value = remote; to.listeners.change();
}
function edit(p, value) { const field = p.fields['node.hostname']; field.value = value; field.listeners.input(); }
function buttons(node) { return (node.tag === 'button' ? [node] : []).concat((node.children || []).filter(x => x instanceof Element).flatMap(buttons)); }
function nodes(node, test) {
 return (test(node) ? [node] : []).concat((node.children || []).filter(x => x instanceof Element).flatMap(x => nodes(x, test)));
}
function grouped() {
 const cfg = policy();
 const ranges = Array.from({length:5}, (_, i) => ({
  source:'*', via:'@inside', target:'192.0.2.' + (32 * i) + '/27', snat:false
 }));
 cfg.value.access.inbound_rules = [...ranges, {...cfg.value.access.inbound_rules[0], snat:true}];
 return cfg;
}
const plan = ok({ diffs: [{resource:'network.example',before:null,after:{}}], impacts: [], warnings: [], adopt: false });
function report(value) {
 const route = {via:'lab',device:'eth1.30',zone:'inside'};
 return {
  routes:value.node.advertise_routes.map(target=>({...route,target,state:'detected'})),
  rules:value.access.inbound_rules.map(r=>({...route,source:r.source,target:r.target,configured:r.via,state:'match'}))
 };
}
function editField(p,key,value) { const f = p.fields[key]; f.value = value; f.listeners.input(); }
const applyButton = p => buttons(p.preview).find(b => b.children[0] === '保存并应用');
function resolved(input, token) {
 const config = structuredClone(input.value);
 for (const r of config.access.inbound_rules) if (r.via === ':auto') {
  r.via = 'lab';
  for (const key of ['source','target'])
   if (r[key] !== '*' && !r[key].includes('/')) r[key] += r[key].includes(':') ? '/128' : '/32';
 }
 return ok({...plan.data,config,inbound:report(config),egress_token:token});
}
let count = 0;
async function test(name, fn) { await fn(); console.log('PASS ' + name); count++; }
(async () => {
 await test('site pairs use exact selected, advertised and ready IPv4 networks and invalidate stale previews', async () => {
  const p=sites(), add=p.fields['site.add'];
  const choices=key=>Array.from(p.fields['site.'+key].children,o=>o.value);
  assert.deepEqual(choices('local'),['',officeNet]);
  assert.deepEqual(choices('remote'),['',remoteNet]);
  assert.equal(add.disabled,true); selectSite(p); assert.equal(add.disabled,false);
  assert.equal(p.dirty,false);
  p.renderRuntime(); assert.equal(p.fields['site.remote'].value,remoteNet);
  add.click(); add.click();
  assert.equal(add.disabled,true);
  assert.deepEqual(p.settings.access.site_pairs,[pair]);
  assert.deepEqual(p.cfg.value.access.site_pairs,[]);
  assert.match(JSON.stringify(p.form),/待应用/);
  p.selectDirection('inbound'); assert.deepEqual(p.settings.access.inbound_rules,p.cfg.value.access.inbound_rules);
  let value;
  handlers.plan=async input=>{value=input.value;return ok({...plan.data,diffs:[
   {resource:'nft.tsg_remote_guard',before:[],after:[pair]}
  ]});};
  await p.previewChanges(); assert.deepEqual(Array.from(value.access.site_pairs),[pair]);
  assert.match(JSON.stringify(p.preview),/Site-to-Site.*保留真实 IP/);
  const oldApply=applyButton(p); let calls=0; p.startJob=()=>{calls++;};
  p.fields['site.remove.0'].click(); await oldApply.click();
  assert.equal(calls,0); assert.equal(p.dirty,false); assert.equal(p.preview.children.length,0);
 });
 await test('site pair removal stays explicit on route loss, source changes and disabling remote routes', async () => {
  const p=sites([pair]), original=p.fields['site.remove.0'];
  p.state.subnets.applied=[]; p.renderRuntime(); original.click();
  assert.deepEqual(p.settings.access.site_pairs,[pair]); assert.equal(p.dirty,false);
  assert.match(JSON.stringify(p.form),/远端路由未就绪/);
  editField(p,'node.advertise_routes','10.1.0.0/24');
  assert.match(JSON.stringify(p.form),/请检查来源接口和本机发布网段/);
  const source=p.fields['access.sources.lab']; source.checked=true;source.listeners.change();
  assert.deepEqual(Array.from(p.fields['site.local'].children,o=>o.value),['','10.1.0.0/24']);
  const accept=p.fields['node.accept_routes'];accept.checked=false;accept.listeners.change();
  assert.equal(p.previewButton.disabled,true);assert.match(p.saved.textContent,/移除 Site-to-Site/);
  assert.deepEqual(p.settings.access.site_pairs,[pair]);p.fields['site.remove.0'].click();
  assert.deepEqual(p.settings.access.site_pairs,[]);assert.equal(p.previewButton.disabled,false);
 });
 await test('site preview confirms the source device binding only on apply',async () => {
  const p=sites(); selectSite(p);p.fields['site.add'].click();
  let applied;
  handlers.plan=async input=>{assert.equal(input.site_token,undefined);return ok({...plan.data,site_token:'pin'});};
  p.startJob=(_,input)=>{applied=input;};
  await p.previewChanges(); await applyButton(p).click();
  assert.equal(applied.site_token,'pin');
  p.state.site_issues={ [officeNet]:'设备已更改' };p.renderRuntime();
  assert.match(JSON.stringify(p.form),/设备已更改/);
 });
 await test('site routing errors point at the responsible panel and retain the saved pair',async () => {
  const p=sites([pair]);p.selectDirection('inbound');
  handlers.plan=async()=>({ok:false,error:'Site-to-Site 远端路由已撤销'});
  await p.previewChanges();
  assert.equal(p.direction,'outbound');
  const pairPanel=nodes(p.form,x=>x.tag==='details'&&x.open&&JSON.stringify(x).includes('Site-to-Site'));
  assert.equal(pairPanel.length,1);assert.deepEqual(p.settings.access.site_pairs,[pair]);
 });
 await test('site pair editor respects read-only permissions, locks, and stale or failed status', async () => {
  for (const writable of [false,true]) {
   const p=sites([pair],writable);
   if (writable) p.setConfigBusy(true);
   assert.equal(p.fields['site.remove.0'].disabled,true);
   p.fields['site.remove.0'].click();assert.deepEqual(p.settings.access.site_pairs,[pair]);
   assert.equal(p.fields['site.local'].disabled,true);
  }
  const p=sites();selectSite(p);p.state.checked_at-=100;p.fields['site.add'].click();
  assert.equal(p.fields['site.add'].disabled,true);assert.equal(p.dirty,false);
  p.state.checked_at+=100;p.renderRuntime();selectSite(p);p.reportUnavailable=true;p.updateSitePairs();
  assert.equal(p.fields['site.add'].disabled,true);
  p.reportUnavailable=false;p.state.subnets.checked_at-=650;p.renderRuntime();
  assert.equal(p.fields['site.local'].disabled,true);
 });
 await test('new grants use automatic egress and only confirmed apply carries the plan token', async () => {
  const p = page('access',policy()), calls=[];
  p.fields['grant.add'].click();
  const select = p.fields['grant.1.via'];
  assert.equal(p.settings.access.inbound_rules[1].via,':auto');
  assert.deepEqual(Array.from(select.children, option=>option.value),[':auto','office','lab','@inside','@wan']);
  assert.equal(select.children[0].children[0],'自动识别');
  editField(p,'grant.1.source','100.96.0.8'); editField(p,'grant.1.target','192.0.2.11');
  handlers.plan=async input=>{calls.push(input);return resolved(input,'token-'+calls.length);};
  let saved; p.startJob=(method,input)=>{assert.equal(method,'apply'); saved=input;};
  await p.previewChanges();
  const section = nodes(p.preview,x=>x.class==='tsg-egress-preview')[0];
  assert.match(JSON.stringify(section),/192.0.2.11.*自动识别.*lab.*eth1.30/);
  assert.doesNotMatch(JSON.stringify(p.preview),/token-1|:auto/);
  assert.equal(saved,undefined); assert.equal(calls[0].egress_token,undefined);
  const old=applyButton(p);
  await p.previewChanges('manual'); const latest=applyButton(p);
  await old.click(); assert.equal(saved,undefined); assert.equal(applyButton(p),latest);
  await latest.click();
  assert.equal(saved.egress_token,'token-2'); assert.equal(saved.replace_snat,'manual');
  assert.equal(calls[1].egress_token,undefined);
  assert.equal(saved.value.access.inbound_rules[1].via,':auto');
  assert.equal(p.settings.access.inbound_rules[1].via,':auto');
 });
 await test('automatic preview accepts equivalent compressed IPv6 host and prefix forms', async () => {
  const p=page('access',policy());
  editField(p,'grant.0.via',':auto');
  editField(p,'grant.0.source','fd7a:115c:a1e0:0:0:0:0:7');
  editField(p,'grant.0.target','2001:db8:0:0::/64');
  handlers.plan=async input=>{
   const result=resolved(input,'ipv6');
   Object.assign(result.data.config.access.inbound_rules[0],{source:'fd7a:115c:a1e0::7/128',target:'2001:db8::/64'});
   result.data.inbound=report(result.data.config);
   return result;
  };
  await p.previewChanges(); assert.ok(applyButton(p)); assert.match(JSON.stringify(p.preview),/自动识别.*eth1.30/);
 });
 await test('manual choices stay explicit and cannot inherit a stale automatic token', async () => {
  const p=page('access',policy());
  editField(p,'grant.0.via',':auto'); handlers.plan=async input=>resolved(input,'old-token');
  let saved; p.startJob=(_,input)=>{saved=input;};
  await p.previewChanges(); const old=applyButton(p);
  editField(p,'grant.0.via','@inside');
  assert.equal(p.preview.children.length,0); await old.click(); assert.equal(saved,undefined);
  await p.previewChanges();await applyButton(p).click();
  assert.equal(saved.egress_token,undefined); assert.equal(saved.value.access.inbound_rules[0].via,'@inside');
 });
 await test('missing token or mismatched automatic result cannot present a confirmation', async () => {
  const p=page('access',policy()); editField(p,'grant.0.via',':auto');
  for(const token of [undefined,'wrong-target']) {
   handlers.plan=async input=>{
    const result=resolved(input,token);
    if(token) result.data.config.access.inbound_rules[0].target='192.0.2.121/32';
    return result;
   };
   await p.previewChanges(); assert.equal(applyButton(p),undefined);
   assert.match(JSON.stringify(p.preview),/未能确认自动出口/);
  }
 });
 await test('collapsed rules report mismatches and uncertainty without silently changing saved scope', async () => {
  const cfg=grouped(), p=page('access',cfg), before=structuredClone(cfg.value);
  const reportData=p.state.inbound=report(cfg.value);
  reportData.rules[0].state='unknown'; reportData.rules[1].state='ambiguous'; reportData.rules[2].state='mismatch';
  reportData.rules[2].message='已改走另一个设备';
  p.updateEgress();
  const group=nodes(p.form,x=>x.tag==='details'&&x.class.includes('tsg-group'))[0];
  const alert=nodes(group.children[0],x=>x.class==='tsg-alert')[0];
  assert.equal(group.open,false); assert.match(alert.textContent,/1 条出口不匹配.*2 条出口未验证/);
  assert.match(JSON.stringify(group),/已改走另一个设备/);
  assert.deepEqual(p.settings,before); assert.equal(p.dirty,false);
  assert.equal(p.fields['grant.1.fix'].hidden,true);
  p.fields['grant.2.fix'].click();
  const expected=structuredClone(before);expected.access.inbound_rules[2].via=':auto';
  assert.deepEqual(p.settings,expected); assert.deepEqual(p.cfg.value,before);assert.equal(p.dirty,true);
  assert.equal(p.fields['grant.2.via'].value,':auto'); assert.equal(p.fields['grant.2.fix'].hidden,true);
  assert.doesNotMatch(alert.textContent,/不匹配/);
  assert.equal(p.preview.children.length,0);
 });
 await test('route checks refresh in place, survive row removal, and do not label changed drafts', async () => {
  const cfg=grouped(), p=page('access',cfg); p.runtime=E('div');
  p.state.checked_at=Date.now()/1000;
  const observation=p.state.inbound=report(cfg.value);
  observation.rules[3].state='mismatch'; observation.rules.reverse();
  const target=p.fields['grant.3.target']; target.focus(); p.renderRuntime();
  assert.equal(p.fields['grant.3.target'],target); assert.equal(target.focused,true);
  assert.equal(p.fields['grant.3.fix'].hidden,false);
  p.fields['grant.0.remove'].click(); assert.equal(p.fields['grant.2.fix'].hidden,false);
  editField(p,'grant.2.target','192.0.2.10'); p.renderRuntime();
  assert.equal(p.fields['grant.2.fix'].hidden,true);
  const routes=nodes(p.form,x=>x.class==='tsg-routes')[0];
  assert.match(JSON.stringify(routes),/192.0.2.0.*lab.*eth1.30.*inside/);
  editField(p,'node.advertise_routes','198.51.100.0/24');
  assert.match(JSON.stringify(routes),/198.51.100.0.*待预览/);assert.doesNotMatch(JSON.stringify(routes),/eth1.30/);
 });
 await test('read-only, pending writes, and stale reports cannot correct a rule', async () => {
  for(const writable of [false,true]) {
   const cfg=policy(), p=page('access',cfg,writable);
   p.state.inbound=report(cfg.value); p.state.inbound.rules[0].state='mismatch';
   p.updateEgress();const fix=p.fields['grant.0.fix'];
   if (writable) p.setConfigBusy(true);
   assert.ok(fix.disabled);fix.click();assert.deepEqual(p.settings,cfg.value);
   p.setConfigBusy(false);p.state.checked_at=Date.now()/1000-100;p.updateEgress();
   assert.equal(fix.hidden,true);fix.click();assert.deepEqual(p.settings,cfg.value);
   assert.match(JSON.stringify(p.form),/出口未验证/);
  }
 });
 await test('overview distinguishes configured, disabled and unverified rules', async () => {
  const cfg=grouped(), p=page('overview',cfg);p.runtime=E('div');
  p.state.inbound=report(cfg.value);p.state.inbound.rules[0].state='mismatch';p.state.inbound.rules[1].state='unknown';
  p.renderRuntime();assert.match(JSON.stringify(p.runtime),/已配置 6 条.*1 条出口不匹配.*1 条出口未验证/);
  p.cfg.value.access.subnet_access=false;p.renderRuntime();
  assert.match(JSON.stringify(p.runtime),/已配置 6 条.*已关闭/);assert.doesNotMatch(JSON.stringify(p.runtime),/出口不匹配/);
 });
 await test('six grants group visually, preserve RPC order, and keep SNAT changes across directions', async () => {
  const cfg = grouped(), p = page('access', cfg);
  const order = nodes(p.form, x => x.class === 'tsg-grant').map(x => x.attrs['data-index']);
  assert.deepEqual(order,[5,0,1,2,3,4]);
  const group = nodes(p.form, x => x.class?.includes('tsg-group') && x.tag === 'details')[0];
  assert.equal(group.open,false);
  const badge = nodes(group,x => x.class === 'tsg-badge')[0];
  assert.match(badge.textContent,/5 条网段规则/);
  const box = p.fields['grant.3.snat']; box.checked = true; box.listeners.change();
  assert.match(badge.textContent,/SNAT 1/);
  const [nav, inbound, outbound] = p.form.children;
  nav.children[1].click(); assert.equal(inbound.hidden,true); assert.equal(outbound.hidden,false);
  assert.equal(nav.children[1].attrs['aria-pressed'],'true');
  nav.children[0].click(); assert.equal(inbound.hidden,false);
  const expected = structuredClone(cfg.value); expected.access.inbound_rules[3].snat = true;
  let payload;
  handlers.plan = async data => { payload = JSON.parse(JSON.stringify(data.value)); return plan; };
  await p.previewChanges();
  assert.deepEqual(payload,expected); assert.equal(cfg.value.access.inbound_rules[3].snat,false);
  assert.equal(nodes(p.preview,x => x.tag === 'details').length,1);
  assert.ok(JSON.stringify(p.preview).includes('SNAT 关闭 → 开启'));
  box.checked = false; box.listeners.change(); assert.equal(p.dirty,false);
  assert.equal(p.preview.children.length,0);
 });
 await test('optional host labels never replace addresses and missing RPC access is harmless', async () => {
  const cfg = policy(), p = page('access',cfg);
  p.state.peers = [{hostname:'Notebook',ips:['100.96.0.7']}];
  p.hostHints = {a:{name:'Storage',ipaddrs:['192.0.2.10']}};
  p.buildForm();
  const endpoints = nodes(p.form,x => x.class === 'tsg-end');
  assert.deepEqual(nodes(p.form,x => x.tag === 'strong').map(x => x.children[0]).filter(x => ['Notebook','Storage'].includes(x)),['Notebook','Storage']);
  assert.ok(JSON.stringify(endpoints).includes('192.0.2.10'));
  assert.equal(p.fields['grant.0.target'].value,'192.0.2.10/32');
  handlers.config = async () => ok(cfg); handlers.status = async () => ok(p.state);
  handlers.getHostHints = async () => { throw new Error('denied'); };
  assert.equal(Object.keys((await p.load())[2].hints).length,0);
 });
 await test('invalid empty selections and unfinished grants give feedback before RPC', async () => {
  const p = page('access',policy()); let calls = 0;
  handlers.plan = async () => { calls++; return plan; };
  const box = p.fields['access.sources.office']; box.checked = false; box.listeners.change();
  assert.equal(p.previewButton.disabled,true); assert.match(p.saved.textContent,/来源接口/);
  await p.previewChanges(); assert.equal(calls,0);
  box.checked = true; box.listeners.change(); assert.equal(p.previewButton.disabled,false);
  p.fields['grant.add'].click(); await p.previewChanges();
  assert.equal(calls,0); assert.match(p.saved.textContent,/补全/);
  p.fields['grant.1.remove'].click(); assert.equal(p.previewButton.disabled,false);
  p.fields['grant.0.remove'].click(); assert.equal(p.previewButton.disabled,true);
  p.fields['access.subnet_access'].checked = false; p.fields['access.subnet_access'].listeners.change();
  assert.equal(p.previewButton.disabled,false);
 });
 await test('a routing error with a target address opens the responsible folded rule', async () => {
  const p = page('access',grouped());
  p.selectDirection('outbound');
  handlers.plan = async () => ({ok:false,error:'反向规则 3（192.0.2.64/27） 无法自动识别出口：存在多个候选'});
  await p.previewChanges();
  assert.equal(p.direction,'inbound'); assert.equal(p.fields['grant.2.source'].focused,true);
  assert.equal(nodes(p.form,x => x.class?.includes('tsg-group') && x.tag === 'details')[0].open,true);
 });
 await test('a server error points to the original index inside a collapsed group', async () => {
  const p = page('access',grouped());
  p.selectDirection('outbound');
  handlers.plan = async () => ({ok:false,error:'反向规则 4：目标不在发布范围内'});
  await p.previewChanges();
  assert.equal(p.direction,'inbound'); assert.equal(p.fields['grant.3.source'].focused,true);
  assert.equal(nodes(p.form,x => x.class?.includes('tsg-group') && x.tag === 'details')[0].open,true);
  assert.ok(JSON.stringify(p.preview).includes('目标不在发布范围内'));
 });
 await test('read-only and background work prevent a preview, and an empty plan cannot be applied', async () => {
  const p = page('access',policy()), ro = page('access',policy(),false);
  let calls = 0; handlers.plan = async () => { calls++; return ok({...plan.data,diffs:[]}); };
  await ro.previewChanges(); p.busy = true; p.updateActions();
  assert.equal(p.previewButton.disabled,true); await p.previewChanges(); assert.equal(calls,0);
  p.busy = false; p.updateActions(); await p.previewChanges();
  assert.equal(calls,1); assert.equal(buttons(p.preview).find(b => b.children[0] === '保存并应用').attrs.disabled,'');
 });
 await test('unavailable LANs stay selected until explicitly removed, including on a read-only page', async () => {
  const cfg = policy(); cfg.value.access.sources = ['missing','office'];
  const p = page('access',cfg,false), old = p.fields['access.sources.missing'];
  assert.equal(old.disabled,true); assert.equal(old.attrs.checked,'');
  old.checked = false; old.listeners.change(); assert.deepEqual(p.settings.access.sources,['missing','office']);
  const editable = page('access',cfg), box = editable.fields['access.sources.missing'];
  box.checked = false; box.listeners.change(); assert.deepEqual(Array.from(editable.settings.access.sources),['office']);
 });
 await test('selecting new LANs and advertising a subnet preserves independent inbound rules in the RPC payload', async () => {
  const p = page('access', policy()), sources = p.fields['access.sources.lab'], routes = p.fields['node.advertise_routes'];
  sources.checked = true; sources.listeners.change();
  routes.value = '192.0.2.0/24\n198.51.100.0/24'; routes.listeners.input();
  let payload; handlers.plan = async input => { payload = JSON.parse(JSON.stringify(input)); return plan; };
  await p.previewChanges();
  assert.deepEqual(payload.value.access.sources, ['office','lab']);
  assert.deepEqual(payload.value.access.inbound_rules, policy().value.access.inbound_rules);
  assert.equal(payload.value.node.advertise_routes.length, 2);
  p.fields['access.subnet_access'].checked = false; p.fields['access.subnet_access'].listeners.change();
  assert.equal(p.settings.access.lan_enabled, true); assert.equal(p.settings.access.remote_enabled, true);
  assert.equal(p.settings.access.inbound_rules.length, 1);
 });
 await test('inbound add, edit and remove invalidate previews without mutating outbound or router settings', async () => {
  const p = page('access', policy());
  handlers.plan = async () => plan;
  await p.previewChanges(); const apply = buttons(p.preview).find(b => b.children[0] === '保存并应用');
  let calls = 0; p.startJob = () => { calls++; };
  p.fields['grant.add'].click(); await apply.click(); assert.equal(calls, 0);
  assert.equal(p.fields['grant.1.source'].focused, true);
  assert.equal(p.settings.access.inbound_rules[1].source, '');
  for (const [key, value] of Object.entries({source:'100.96.0.8',via:'office',target:'192.0.2.11'})) {
   const field = p.fields['grant.1.' + key]; field.value = value; field.listeners.input();
  }
  p.fields['grant.0.remove'].click();
  assert.equal(p.settings.access.inbound_rules.length, 1);
  assert.equal(p.settings.access.inbound_rules[0].source, '100.96.0.8');
  assert.equal(p.fields['grant.1.source'], undefined);
  assert.deepEqual(p.settings.access.sources, ['office']); assert.equal(p.settings.access.lan_enabled, true);
  assert.equal(p.settings.node.advertise_exit, false);
  p.setConfigBusy(true); assert.equal(p.fields['grant.0.source'].disabled, true); assert.equal(p.fields['grant.add'].disabled, true);
  p.fields['grant.0.remove'].click(); assert.equal(p.settings.access.inbound_rules.length, 1);
  p.setConfigBusy(false); assert.equal(p.fields['grant.0.source'].disabled, false);
 });
 await test('SNAT is per peer, invalidates stale previews and follows rows after deletion', async () => {
  const p = page('access', policy());
  handlers.plan = async () => plan;
  await p.previewChanges();
  const stale = buttons(p.preview).find(b => b.children[0] === '保存并应用');
  let applied = false; p.startJob = () => { applied = true; };
  const snat = p.fields['grant.0.snat'];
  assert.equal(snat.type, 'checkbox'); assert.equal(!!snat.checked, false);
  snat.checked = true; snat.listeners.change();
  await stale.click(); assert.equal(applied, false);
  let payload; handlers.plan = async data => { payload = data; return plan; };
  await p.previewChanges();
  assert.equal(payload.value.access.inbound_rules[0].snat, true);
  assert.equal(payload.value.access.lan_enabled, true);
  p.fields['grant.add'].click();
  assert.equal(p.settings.access.inbound_rules[1].snat, false);
  assert.equal(p.fields['grant.0.snat'].attrs.checked, '');
  p.fields['grant.0.remove'].click();
  snat.checked = false; snat.listeners.change();
  assert.equal(p.settings.access.inbound_rules[0].snat, false);
  p.setConfigBusy(true); assert.equal(p.fields['grant.0.snat'].disabled, true);
 });
 await test('replacing a matching manual SNAT requires a new preview and explicit confirmation', async () => {
  const p = page('access', policy()), calls = [];
  handlers.plan = async data => {
   calls.push(data);
   return ok({...plan.data, snat_candidates:[{id:'manual',label:'fixture'}]});
  };
  let applied; p.startJob = (method, data) => { applied = data; };
  await p.previewChanges(); assert.equal(calls[0].replace_snat, undefined);
  await buttons(p.preview).find(b => b.children[0].includes('预览替换')).click();
  assert.equal(calls[1].replace_snat, 'manual'); assert.equal(applied, undefined);
  await buttons(p.preview).find(b => b.children[0] === '保存并应用').click();
  assert.equal(applied.replace_snat, 'manual');
  await buttons(p.preview).find(b => b.children[0].includes('保留手工')).click();
  assert.equal(calls[2].replace_snat, undefined);
 });
 await test('read-only mode and legacy preview keep reverse permissions explicit', async () => {
  const cfg = policy(); cfg.legacy_inbound = true;
  cfg.value.access.inbound_rules = [{source:'*',via:'@inside',target:'192.0.2.0/24'}];
  const p = page('access',cfg,false);
  assert.ok(JSON.stringify(p.form).includes('旧版'));
  assert.equal(p.fields['grant.0.via'].disabled, true); assert.equal(p.fields['grant.0.remove'].disabled, true);
  assert.equal(p.fields['grant.0.snat'].disabled, true);
  p.fields['grant.0.snat'].checked = true; p.fields['grant.0.snat'].listeners.change();
  p.fields['grant.add'].click(); assert.deepEqual(p.settings.access.inbound_rules, cfg.value.access.inbound_rules);
 });
 await test('editing while a preview is pending discards its response', async () => {
  const p = page(), d = deferred(); handlers.plan = () => d.promise;
  const pending = p.previewChanges(); edit(p, 'new-name'); d.resolve(plan); await pending;
  assert.equal(p.preview.children.length, 0); assert.equal(p.settings.node.hostname, 'new-name');
 });
 await test('an older preview cannot replace a newer preview', async () => {
  const p = page(), old = deferred(), latest = deferred(); let calls = 0;
  handlers.plan = () => (++calls === 1 ? old : latest).promise;
  const first = p.previewChanges(), second = p.previewChanges(); latest.resolve(plan); await second;
  const shown = p.preview.children; old.resolve(ok({ ...plan.data, warnings: ['stale'] })); await first;
  assert.equal(p.preview.children, shown);
 });
 await test('a retained old Apply callback cannot submit a changed draft', async () => {
  const p = page(); handlers.plan = async () => plan; let calls = 0; p.startJob = () => { calls++; };
  await p.previewChanges(); const apply = buttons(p.preview).find(b => b.children[0] === '保存并应用');
  edit(p, 'changed'); await apply.click(); assert.equal(calls, 0);
 });
 await test('cancelled preview cannot later submit through its old callback', async () => {
  const p = page(); handlers.plan = async () => plan; let calls = 0; p.startJob = () => { calls++; };
  await p.previewChanges(); const actions = buttons(p.preview); actions.find(b => b.children[0] === '取消').click();
  await actions.find(b => b.children[0] === '保存并应用').click(); assert.equal(calls, 0);
 });
 await test('node action completion preserves an existing unapplied hostname', async () => {
  const p = page(); edit(p, 'draft'); handlers.job_status = async () => ok({ state: 'done', action: 'node_action' });
  let reloads = 0; p.reloadConfig = async () => { reloads++; }; await p.watchJob('node-job');
  assert.equal(reloads, 0); assert.equal(p.dirty, true); assert.equal(p.settings.node.hostname, 'draft'); assert.equal(p.fields['node.hostname'].disabled, false);
 });
 await test('configuration enqueue locks inputs and failure preserves the draft', async () => {
  const p = page(), d = deferred(); edit(p, 'draft'); handlers.apply = () => d.promise;
  const pending = p.startJob('apply', {}); assert.equal(p.fields['node.hostname'].disabled, true); assert.equal(p.reloadButton.disabled, true);
  d.reject(new Error('enqueue failed')); await pending;
  assert.equal(p.fields['node.hostname'].disabled, false); assert.equal(p.dirty, true); assert.equal(p.settings.node.hostname, 'draft');
 });
 await test('successful apply reloads its committed result and unlocks rebuilt fields', async () => {
  const p = page(), d = deferred(); edit(p, 'committed'); handlers.apply = async () => ok({ id: 'apply-job' });
  handlers.job_status = () => d.promise; handlers.config = async () => { const c = fresh(); c.value.node.hostname = 'committed'; c.revision = 'r2'; return ok(c); };
  const pending = p.startJob('apply', {}); await Promise.resolve(); assert.equal(p.fields['node.hostname'].disabled, true);
  edit(p, 'should-not-change'); assert.equal(p.settings.node.hostname, 'committed');
  d.resolve(ok({ state: 'done', action: 'apply', result: { applied: true } })); await pending;
  assert.equal(p.cfg.revision, 'r2'); assert.equal(p.dirty, false); assert.equal(p.fields['node.hostname'].disabled, false); assert.equal(p.settings.node.hostname, 'committed');
 });
 await test('failed apply unlocks inputs and retains the submitted draft', async () => {
  const p = page(); edit(p, 'draft'); handlers.job_status = async () => ok({ state: 'failed', action: 'apply', error: 'validation failed' });
  await p.watchJob('failed-job'); assert.equal(p.dirty, true); assert.equal(p.settings.node.hostname, 'draft'); assert.equal(p.configBusy, false);
 });
 await test('editing during a config refresh preserves the newer draft', async () => {
  const p = page(), d = deferred(); handlers.config = () => d.promise;
  const pending = p.reloadConfig(); edit(p, 'newer'); d.resolve(ok(fresh())); await pending;
  assert.equal(p.settings.node.hostname, 'newer'); assert.equal(p.dirty, true);
 });
 await test('a failed stale preview cannot overwrite cleared feedback', async () => {
  const p = page(), d = deferred(); handlers.plan = () => d.promise;
  const pending = p.previewChanges(); edit(p, 'changed'); d.reject(new Error('old failure')); await pending;
  assert.equal(p.preview.children.length, 0);
 });
 await test('enabling remote subnet forwarding includes native route acceptance in the same draft', async () => {
  const p = page(); p.settings.access.remote_enabled = false; p.settings.node.accept_routes = false;
  p.field('node', 'accept_routes', 'Accept', 'bool'); p.field('access', 'remote_enabled', 'Remote', 'bool');
  const remote = p.fields['access.remote_enabled']; remote.checked = true; remote.listeners.change();
  assert.equal(p.settings.node.accept_routes, true); assert.equal(p.fields['node.accept_routes'].checked, true); assert.equal(p.dirty, true);
 });
 await test('turning off native route acceptance also disables dependent LAN forwarding', async () => {
  const p = page(); p.settings.access.remote_enabled = true; p.settings.node.accept_routes = true;
  p.field('node', 'accept_routes', 'Accept', 'bool'); p.field('access', 'remote_enabled', 'Remote', 'bool');
  const accept = p.fields['node.accept_routes']; accept.checked = false; accept.listeners.change();
  assert.equal(p.settings.access.remote_enabled, false); assert.equal(p.fields['access.remote_enabled'].checked, false);
 });
 await test('subnet sync completion preserves an unapplied draft and does not display a DNS timestamp', async () => {
  const p = page(); edit(p, 'draft'); handlers.job_status = async () => ok({ state: 'done', action: 'subnet_sync', result: { state: { checked_at: 1 } } });
  await p.watchJob('subnet-job'); assert.equal(p.settings.node.hostname, 'draft'); assert.equal(p.dirty, true);
  assert.ok(!JSON.stringify(p.jobOutput).includes('DNS 最近成功'));
 });
 await test('five-minute subnet fallback stays fresh and eventually reports a stopped worker', async () => {
  const p = moduleValue.page('access');
  Object.assign(p, { runtime: E('div'), writable: true, cfg: { value: { access: {} } }, state: { subnets: {
   enabled: true, checked_at: Date.now() / 1000 - 305, poll_seconds: 300, state: 'ok', applied: ['203.0.113.0/24'],
   rows: [{ cidr: '203.0.113.0/24', state: 'ready', peers: ['fixture'], reason: 'ready' }]
  } } });
  p.renderRuntime();
  assert.ok(!JSON.stringify(p.runtime).includes('子网同步状态已过期'));
  assert.ok(JSON.stringify(p.runtime).includes('已放行'));
  p.state.subnets.checked_at = Date.now() / 1000 - 660;
  p.renderRuntime();
  assert.ok(JSON.stringify(p.runtime).includes('子网同步状态已过期'));
 });
 console.log(`${count} UI behavior assertions passed`);
})().catch(e => { console.error(e); process.exitCode = 1; });
