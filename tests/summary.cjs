#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = path.join(__dirname, '../packages/luci-app-tailscale-gateway/htdocs/luci-static/resources/tailscale-gateway');
const version = fs.readdirSync(root).filter(name => name.startsWith('v0_')).sort().at(-1);
const source = fs.readFileSync(path.join(root, version, 'summary.js'), 'utf8');
const summary = vm.runInNewContext('(function(){' + source + '\n})()', {
 baseclass: { extend: module => module }, _: text => text
});
let count = 0;
function check(label, callback) {
 callback();
 console.log('PASS ' + label);
 count++;
}
const host = { source: '100.96.0.7/32', target: '192.0.2.10/32', via: 'lab', snat: true };
const wide = { source: '*', target: '2001:db8::/32', via: '@outside', snat: false };
const off = { ...host, snat: false };
const access = (rows, active = true) => ({ subnet_access: active, inbound_rules: rows });
const preview = (before, after) => summary.describe({ diffs: [{ resource: 'tailscale_gateway.access', before, after }] });
check('no changes need no summary', () => {
 assert.equal(summary.describe({ diffs: [] }).length, 0);
});
check('removing a leading row does not rewrite other grants', () => {
 const lines = preview(access([wide,host]), access([host]));
 assert.equal(lines.length, 1);
 assert.match(lines[0], /全部来源.*2001:db8::\/32.*整个区域 outside.*移除/);
});
check('moving a row and toggling SNAT is a single change', () => {
 const lines = preview(access([wide,host]), access([off,wide]));
 assert.equal(lines.length, 1);
 assert.match(lines[0], /100\.96\.0\.7 → 192\.0\.2\.10 · lab · SNAT 开启 → 关闭/);
});
check('pure reordering does not claim any grants were revoked', () => {
 assert.match(preview(access([wide,host]), access([host,wide]))[0], /调整反向规则顺序/);
});
check('a single egress correction keeps the same grant and SNAT setting', () => {
 const lines = preview(access([host,wide]), access([wide,{...host,via:'office'}]));
 assert.equal(lines.length, 1);
 assert.match(lines[0], /100\.96\.0\.7 → 192\.0\.2\.10 · 出口 lab → office · SNAT 保持开启/);
 assert.doesNotMatch(lines[0], /移除|新增/);
 assert.match(preview(access([wide]), access([{...wide,via:'lan'}]))[0], /出口 整个区域 outside → lan · SNAT 保持关闭/);
});
check('multiple simultaneous removals and additions are not paired arbitrarily', () => {
 const exits = (...names) => access(names.map(via => ({...host,via})));
 const lines = preview(exits('a','b'), exits('c','d'));
 assert.equal(lines.length,4);
 assert.equal(lines.filter(line => line.includes('移除授权')).length,2);
 assert.equal(lines.filter(line => line.includes('新增授权')).length,2);
});
check('duplicate scopes are counted individually', () => {
 const lines = preview(access([off,host]), access([host,host]));
 assert.equal(lines.length, 1);
 assert.match(lines[0], /SNAT 关闭 → 开启/);
});
check('inbound revocation and inactive edits retain stored choices', () => {
 assert.match(preview(access([host]), access([host],false))[0], /撤销.*SNAT.*保留/);
 assert.match(preview(access([],false), access([wide],false))[0], /未启用.*全部来源/);
});
check('explicit replacement identifies the right manual NAT and scope', () => {
 const replacement = { name:'manual', options:{name:'Return path',src_ip:host.source,dest_ip:host.target,src:'inside',proto:['all']} };
 const plan = { diffs:[{ resource:'firewall.manual', before:replacement, after:null }], replacement };
 assert.match(summary.describe(plan)[0], /替换手工 SNAT「Return path」.*100\.96\.0\.7 → 192\.0\.2\.10.*整个区域 inside/);
});
check('authoritative normalized plan wins over the raw draft', () => {
 const config = { access:access([off]) };
 const old = { access:access([host]) };
 const lines = summary.describe({ diffs:[{ resource:'firewall.tsg_inbound_nat_0' }],config }, old, old);
 assert.match(lines[0], /SNAT 开启 → 关闭/);
});
check('linked routing, LAN sources and DNS settings use readable labels', () => {
 const previous = { node:{accept_routes:true},access:{remote_enabled:true,sources:['a','b']},dns:{mode:'sync'} };
 const draft = { node:{accept_routes:false},access:{remote_enabled:false,sources:['b','c']},dns:{mode:'off'} };
 const lines = summary.describe({ diffs:[{resource:'network.fixture'}] }, previous, draft).join(' ');
 assert.match(lines, /接收远端路由.*关闭/);
 assert.match(lines, /本地网络访问远端子网.*关闭/);
 assert.match(lines, /新增 c，移除 a/);
 assert.match(lines, /DNS 同步.*关闭并清理/);
});
check('Site-to-Site previews use the effective pair diff once and preserve direction', () => {
 const first='192.0.2.0/24 203.0.113.0/24', second='198.51.100.0/24 203.0.113.0/24';
 const lines=summary.describe({diffs:[
  {resource:'nft.tsg_remote_guard',before:[first],after:[second]},
  {resource:'tailscale_gateway.access',before:{site_pairs:[first]},after:{site_pairs:[second]}}
 ]});
 assert.equal(lines.length,2);
 assert.match(lines[0],/192.0.2.0.24 → 203.0.113.0.24.*移除配对.*SNAT/);
 assert.match(lines[1],/198.51.100.0.24 → 203.0.113.0.24.*真实 IP.*ACL/);
 assert.match(preview({site_pairs:[first]},{site_pairs:[],remote_enabled:false}).join(' '),/移除配对并停止转发/);
});
console.log(count + ' summary assertions passed');
