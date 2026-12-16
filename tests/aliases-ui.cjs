#!/usr/bin/env node
// Exercise the shipped alias editor and name lookup without a live ubus.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = path.join(__dirname,'../packages/luci-app-tailscale-gateway/htdocs/luci-static/resources/tailscale-gateway');
const version = fs.readdirSync(root).filter(x => x.startsWith('v0_')).sort().at(-1);
class Element {
 constructor(tag, attrs = {}, children = []) {
  this.tag = tag; this.children = children; this.value = ''; this.listeners = {};
  this.textContent = children.filter(x => typeof x === 'string').join('');
  Object.assign(this,attrs);
 }
 setAttribute(k,v) { this[k] = v; }
 addEventListener(k,f) { this.listeners[k] = f; }
 focus() { this.focused = true; }
}
const E = (...args) => new Element(...args);
const find = (n,match) => n instanceof Element && (match(n) ? n : n.children.map(x=>find(x,match)).find(Boolean));
let modal, calls, handlers;
const context = {
 E, URL, _:x=>x, baseclass:{extend:o=>o},
 rpc:{declare:({method})=>async (...args)=>{
  calls.push([method,...args]);
  return handlers[method](...args);
 }},
 dom:{content(el,content){el.children = Array.isArray(content) ? content : [content];}},
 ui:{showModal(_,body){ modal = body[0]; }, hideModal(){ modal.isConnected = false; modal = null; }}
};
function load(module) {
 return vm.runInNewContext('(function(){'+fs.readFileSync(path.join(root,version,module+'.js'),'utf8')+'\n})()', context);
}
const aliases = context.aliases = load('aliases');
const permissions = load('permissions');
const byId = id => find(modal,x => x.id === 'tsg-alias-' + id);
const action = title => find(modal,x => x.tag === 'button' && x.textContent === title);
const mac = '02:00:00:11:22:AA', lan = {kind:'lan',id:mac,name:'存储设备'};
const peer = {kind:'peer',id:'nLaptopCNTRL',name:'笔记本'};
const ip = '192.0.2.10', source = '100.96.0.7';
const data = (revision, entries) => ({ok:true,data:{revision,entries}});
function page() {
 const p = {
  aliasData:{revision:'a',entries:[lan,peer]}, hostHints:{[mac.toLowerCase()]:{name:'store',ipaddrs:[ip],ip6addrs:['2001:db8:0:0:0:0:0:10']}},
  state:{peers:[{id:peer.id,ips:[source],hostname:'laptop'}]}, writable:true, namesVersion:0,
  renderRuntime(){this.rendered = true;}, aliasPanel:{message:E('span')},
  dirty:true, previewSequence:3, settings:{node:{hostname:'unapplied'}}
 };
 return p;
}
let count=0;
async function test(label, fn) {
 handlers={}; modal=null; calls=[]; await fn(); count++; console.log('PASS',label);
}
(async()=>{
 await test('MAC normalization rejects ambiguous and non-unicast addresses', ()=>{
  assert.equal(aliases.macAddress(' 02-00-00-11-22-aa '),mac);
  for(const x of ['','00:00:00:00:00:00','01:00:00:00:00:00','FF:FF:FF:FF:FF:FF','02:00-00-11-22-aa',ip])
   assert.equal(aliases.macAddress(x),'');
 });
 await test('aliases follow stable identities, not a reused address or system hostname', ()=>{
  const p=page(), dir=aliases.inventory(p);
  assert.equal(dir.peers.get(source),peer.name); assert.equal(dir.clients.get(ip),lan.name);
  assert.equal(dir.clients.get('2001:db8::10'),lan.name);
  p.hostHints[mac.toLowerCase()].ipaddrs=['192.0.2.11'];
  p.hostHints['02:00:00:11:22:BB']={ipaddr:ip,name:'other'};
  p.state.peers[0].id='nNewCNTRL';
  const next=aliases.inventory(p);
  assert.equal(next.clients.get(ip),'other');assert.equal(next.clients.get('192.0.2.11'),lan.name);
  assert.equal(next.peers.get(source),'laptop');
  assert.ok(next.rows.some(x=>x.alias===peer.name && !x.ips.length));
 });
 await test('conflicting hints suppress a misleading label', ()=>{
  const p=page(); p.hostHints['02:00:00:11:22:BB']={ipaddrs:[ip],name:'other'};
  assert.equal(aliases.inventory(p).clients.has(ip),false);
 });
 await test('clearing restores the existing host hint, including on a single-host rule', ()=>{
  const p=page(), rule={source:source+'/32',target:ip+'/32',via:'lan',snat:true};
  Object.assign(p,{fields:{},cfg:{zones:[]},field:()=>E('input')});
  p.settings={node:{advertise_routes:['192.0.2.0/24']},access:{sources:[],internet_zones:[],inbound_rules:[rule]}};
  p.cfg.value=structuredClone(p.settings);
  const form=E('div',{},permissions.build(p,[['lan','lan']]));
  const label=()=>find(form,x=>x.class==='tsg-path').children[2].children[1].children[0].textContent;
  assert.equal(label(),lan.name);
  const field=p.fields['grant.0.target']; p.aliasData.entries=[];p.updateGrantNames();
  assert.equal(label(),'store');assert.equal(p.fields['grant.0.target'],field);assert.deepEqual(p.settings,p.cfg.value);
 });
 await test('manually adding an offline MAC only submits presentation metadata',async()=>{
  const p=page(), draft=structuredClone(p.settings);
  handlers.alias_set=entry=>data('b',[...p.aliasData.entries,entry]);
  aliases.editor(p);
  byId('mac').value='02-00-00-00-00-cc';byId('name').value='  客厅电视  ';
  await action('保存别名').click();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[['alias_set',{revision:'a',kind:'lan',id:'02:00:00:00:00:CC',name:'客厅电视'}]]);
  assert.equal(p.aliasData.revision,'b');assert.equal(p.namesVersion,1);assert.equal(modal,null);
  assert.equal(p.dirty,true);assert.deepEqual(p.settings,draft);assert.equal(p.previewSequence,3);
 });
 await test('clearing requires a separate confirmation and sends an empty label',async()=>{
  const p=page(); handlers.alias_set=()=>data('b',[lan]);
  aliases.editor(p,aliases.inventory(p).byPeer.get(p.state.peers[0]));
  await action('清除别名').click();assert.equal(calls.length,0);
  await action('确认清除').click();assert.equal(calls.length,1);assert.equal(calls[0][1].id,peer.id);
  assert.equal(calls[0][1].name,'');assert.equal(aliases.inventory(p).peers.get(source),'laptop');
 });
 await test('read-only mode, invalid names, duplicate MACs and cancellation cannot submit',async()=>{
  const p=page(); p.writable=false; aliases.editor(p);assert.equal(modal,null);
  p.writable=true; aliases.editor(p);
  byId('mac').value=mac; byId('name').value='other';await action('保存别名').click();
  byId('mac').value='02:00:00:11:22:CC';
  for(const value of [' ','x'.repeat(49),'a\u0007b','a\u202eb']){
   byId('name').value=value;await action('保存别名').click();
  }
  action('取消').click();assert.equal(modal,null);assert.equal(calls.length,0);
 });
 await test('saving once locks controls, a conflict preserves the draft and old revision',async()=>{
  const p=page(); let resolve; handlers.alias_set=()=>new Promise(r=>{resolve=r;});
  aliases.editor(p,aliases.inventory(p).rows.find(r=>r.kind==='lan'));
  byId('name').value='新别名';const save=action('保存别名');const request=save.click();
  assert.equal(save.disabled,true); await save.click();assert.equal(calls.length,1);
  resolve({ok:false,error:'conflict'});await request;
  assert.equal(save.disabled,false);assert.equal(byId('name').value,'新别名');
  assert.equal(p.aliasData.revision,'a');assert.equal(find(modal,x=>x.role==='alert').textContent,'conflict');
 });
 await test('discovery and alias RPCs fail independently',async()=>{
  handlers.aliases=()=>data('0',[peer]); handlers.getHostHints=()=>{throw Error('no hints');};
  const partial=await aliases.load();assert.equal(partial.noHints,true);assert.equal(partial.data.entries[0],peer);
  handlers.aliases=()=>({ok:false,error:'unavailable'}); handlers.getHostHints=()=>page().hostHints;
  const fallback=await aliases.load();assert.equal(fallback.data.error,'unavailable');assert.equal(fallback.noHints,false);
  const p=page();p.aliasData=fallback.data;aliases.editor(p);assert.equal(modal,null);
 });
 console.log(count+' device alias UI assertions passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
