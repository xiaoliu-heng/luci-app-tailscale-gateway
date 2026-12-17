'use strict';
'require baseclass';

const labels = {
 node: {
  hostname: _('节点名称'), autostart: _('开机启动 Tailscale'), accept_routes: _('接收远端路由'),
  advertise_exit: _('提供 Exit Node'), advertise_routes: _('发布的子网')
 },
 access: {
  lan_enabled: _('本地网络访问 Tailnet 节点'), remote_enabled: _('本地网络访问远端子网'),
  router_access: _('Tailnet 访问路由器服务'), sources: _('本地来源网络'), targets: _('Tailnet 目标网段'),
  remote_exclude: _('排除的远端子网'), internet_zones: _('互联网出口区域'), local_routes: _('本地优先网段'),
  interface: _('Tailscale 接口'), device: _('网络设备'), zone: _('防火墙区域')
 },
 uplink: {
  enabled: _('优先上联'), preferred: _('IPv4 优先接口'), preferred6: _('IPv6 优先接口'), table: _('专用路由表'),
  probes: _('IPv4 探测地址'), probes6: _('IPv6 探测地址'), interval: _('探测间隔（秒）'),
  fail_count: _('连续失败次数'), recover_count: _('连续恢复次数'), restart_on_change: _('出口变化时重连')
 },
 dns: { mode: _('DNS 同步'), instance: _('dnsmasq 实例'), interval: _('兜底检查间隔（秒）'), retry: _('失败重试间隔（秒）') }
};
const modes = { sync: _('自动同步'), paused: _('暂停并保留规则'), off: _('关闭并清理托管规则') };
const address = ip => String(ip).replace(String(ip).includes(':') ? /\/128$/ : /\/32$/, '');
const scope = via => via === ':auto' ? _('自动识别') : via.startsWith('@') ? _('整个区域 ') + via.slice(1) : via;
const flag = enabled => enabled ? _('开启') : _('关闭');

function setting(label, key, before, after) {
 if (Array.isArray(before) && Array.isArray(after)) {
  const add = after.filter(v => !before.includes(v)), remove = before.filter(v => !after.includes(v));
  return label + ' · ' + ([add.length && _('新增 ') + add.join('、'), remove.length && _('移除 ') + remove.join('、')]
   .filter(Boolean).join('，') || _('调整顺序'));
 }
 function show(value) {
  if (typeof value === 'boolean') return flag(value);
  if (key === 'mode' && modes[value]) return modes[value];
  return value == null || value === '' ? _('未指定') : String(value);
 }
 return label + ' · ' + show(before) + ' → ' + show(after);
}

function sitePairs(before, after, remoteEnabled) {
 const lines = [];
 for (const pair of before) if (!after.includes(pair))
  lines.push('Site-to-Site · ' + pair.replace(' ', ' → ') +
   (remoteEnabled ? _(' · 移除配对，后续放行的新连接使用 SNAT') : _(' · 移除配对并停止转发')));
 for (const pair of after) if (!before.includes(pair))
  lines.push('Site-to-Site · ' + pair.replace(' ', ' → ') + _(' · 新连接保留真实 IP，请检查对端回程路由和 ACL'));
 return lines;
}

function inbound(before, after) {
 const lines = [], old = before.inbound_rules || [], next = after.inbound_rules || [];
 if (before.subnet_access !== after.subnet_access) {
  lines.push(after.subnet_access ? _('启用反向访问，共 ') + next.length + _(' 条授权') :
   _('关闭反向访问，撤销托管的放行和配套 SNAT，保留规则设置'));
 }
 const identity = r => [address(r.source), address(r.target), r.via].join(' ');
 if (old.length === next.length && old.every((r, i) => identity(r) === identity(next[i]) && !!r.snat === !!next[i].snat)) return lines;

 // Compare grants by scope, not by their generated firewall slot. Preserve
 // duplicates and pair opposite changes to identify individual SNAT toggles.
 const groups = new Map();
 function group(rule) {
  const key = identity(rule);
  if (!groups.has(key)) groups.set(key, { rule, removed: [], added: [] });
  return groups.get(key);
 }
 for (const r of old) group(r).removed.push(!!r.snat);
 for (const r of next) {
  const bucket = group(r), match = bucket.removed.indexOf(!!r.snat);
  if (match < 0) bucket.added.push(!!r.snat);
  else bucket.removed.splice(match, 1);
 }
 const prefix = after.subnet_access === false ? _('未启用 · ') : '';
 const size = lines.length;
 const moves = new Map();
 for (const { rule, removed, added } of groups.values()) {
  const source = rule.source === '*' ? _('全部来源（*）') : address(rule.source);
  const pair = prefix + source + ' → ' + address(rule.target) + ' · ';
  const label = pair + scope(rule.via) + ' · ';
  while (removed.length && added.length) {
   const enabled = added.pop();
   const impact = enabled ? _('，目标将看到网关地址') : _('，请确认回程路由');
   lines.push(label + 'SNAT ' + flag(removed.pop()) + ' → ' + flag(enabled) + (prefix ? '' : impact));
  }
  for (const snat of removed.concat(added)) {
   const key = pair + Number(snat);
   if (!moves.has(key)) moves.set(key, { pair, snat, from: [], to: [] });
   const change = moves.get(key);
   (removed.length ? change.from : change.to).push(scope(rule.via));
  }
 }
 // Only pair a unique move. Multiple exits for the same endpoints could
 // otherwise be assigned an arbitrary before → after mapping.
 for (const { pair, snat, from, to } of moves.values()) {
  if (from.length === 1 && to.length === 1) {
   lines.push(pair + _('出口 ') + from[0] + ' → ' + to[0] + _(' · SNAT 保持') + flag(snat));
   continue;
  }
  for (const via of from) lines.push(pair + via + ' · ' + (snat ? _('移除授权及配套 SNAT') : _('移除授权')));
  for (const via of to) lines.push(pair + via + ' · ' + _('新增授权，SNAT ') + flag(snat));
 }
 if (lines.length === size) lines.push(_('调整反向规则顺序，授权范围和 SNAT 设置保留'));
 return lines;
}

return baseclass.extend({
 describe: function(plan, previousValue, draftValue) {
  const diffs = plan.diffs || [], lines = [];
  if (!diffs.length && !plan.replacement) return lines;
  for (const [group, fields] of Object.entries(labels)) {
   const key = group === 'node' ? 'tailscale.preferences' : 'tailscale_gateway.' + group;
   const diff = diffs.find(d => d.resource === key) || {};
   const before = diff.before || (previousValue || {})[group];
   const after = diff.after || (plan.config || {})[group] || (draftValue || {})[group];
   if (!before || !after) continue;
   if (group === 'access') lines.push(...inbound(before, after));
   for (const [name, label] of Object.entries(fields))
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name]))
     lines.push(setting(label, name, before[name], after[name]));
  }
  // The guard can change independently of the UCI section. Show each
  // direction once, using the plugin's effective pairs when available.
  const guard = diffs.find(d => d.resource === 'nft.tsg_remote_guard');
  const access = diffs.find(d => d.resource === 'tailscale_gateway.access');
  const old = access?.before || previousValue?.access;
  const next = access?.after || plan.config?.access || draftValue?.access;
  lines.push(...sitePairs(guard?.before || old?.site_pairs || [], guard?.after || next?.site_pairs || [], next?.remote_enabled !== false));
  if (plan.replacement) {
   const { name, options: o } = plan.replacement;
   lines.push(_('替换手工 SNAT「') + (o.name || name) + '」 · ' + address(o.src_ip) + ' → ' +
    address(o.dest_ip) + ' · ' + _('原出口 ') + (o.device || scope('@' + o.src)));
  }
  if (!lines.length) lines.push(_('更新 ') + diffs.length + _(' 项系统配置，请核对技术详情'));
  return lines;
 }
});
