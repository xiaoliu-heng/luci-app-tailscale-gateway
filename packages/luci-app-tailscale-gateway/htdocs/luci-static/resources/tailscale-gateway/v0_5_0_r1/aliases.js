'use strict';
'require baseclass';
'require dom';
'require rpc';
'require ui';

const method = (name, params) => rpc.declare({
 object: 'luci.tailscale_gateway', method: name, params, expect: { '': {} }, reject: true
});
const read = method('aliases', []), write = method('alias_set', ['data']);
const hostHints = rpc.declare({ object: 'luci-rpc', method: 'getHostHints', expect: { '': {} }, reject: true });

function unpack(result) {
 if (!result?.ok || !result.data?.revision || !Array.isArray(result.data.entries))
  throw new Error(result?.error || _('无法读取设备别名。'));
 return result.data;
}

// Alias storage and network discovery are independent. Neither should block
// ordinary gateway administration if an optional RPC is unavailable.
async function load() {
 const [hints, data] = await Promise.all([
  Promise.resolve().then(() => hostHints()).catch(() => null),
  Promise.resolve().then(() => read()).then(unpack).catch(error => ({ entries: [], error: error.message }))
 ]);
 return { hints: hints || {}, data, noHints: !hints };
}
function macAddress(value) {
 const mac = String(value || '').trim().toUpperCase();
 if (!/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$|^(?:[0-9A-F]{2}-){5}[0-9A-F]{2}$/.test(mac)) return '';
 const id = mac.replace(/-/g, ':');
 return id === '00:00:00:00:00:00' || (parseInt(id.slice(0, 2), 16) & 1) ? '' : id;
}
function address(ip) {
 if (/^[\da-f:.]+$/i.test(ip) && ip.includes(':')) {
  try { return new URL('http://[' + ip + ']/').hostname.slice(1, -1); }
  catch (_) { /* Retain input for partial addresses in an open editor. */ }
 }
 return ip;
}
function list(x) { return Array.isArray(x) ? x : x ? [x] : []; }
function inventory(p) {
 const devices = new Map(), peers = new Map(), clients = new Map(), byPeer = new Map();
 const saved = new Map((p.aliasData?.entries || []).map(entry => [entry.kind + ':' + entry.id, entry]));
 function remember(kind, id, name, ips) {
  const key = kind + ':' + id, alias = id ? saved.get(key)?.name || '' : '';
  const item = { kind, id, name, alias, ips: Array.from(new Set(ips.filter(Boolean).map(address))) };
  if (id) devices.set(key, item);
  return item;
 }
 function mapNames(items, map) {
  // Two MACs advertising one IP must never lend each other their labels.
  const owners = new Set();
  for (const item of items) for (const ip of item.ips) {
   if (owners.has(ip)) { map.delete(ip); continue; }
   owners.add(ip);
   const label = item.alias || item.name;
   if (label || item.kind === 'peer') map.set(ip, label);
  }
 }
 const local = [];
 for (const [mac, hint] of Object.entries(p.hostHints || {})) {
  if (!hint) continue;
  const ips = [...list(hint.ipaddrs || hint.ipaddr), ...list(hint.ip6addrs || hint.ip6addr)];
  local.push(remember('lan', macAddress(mac), hint.name || '', ips));
 }
 for (const peer of p.state.peers || []) {
  const id = /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(peer.id || '') ? peer.id : '';
  byPeer.set(peer, remember('peer', id, peer.hostname || (peer.dns_name || '').replace(/\.$/, ''), peer.ips || []));
 }
 for (const [key, entry] of saved) {
  if (!devices.has(key)) remember(entry.kind, entry.id, '', []);
 }
 mapNames(local, clients);
 mapNames(byPeer.values(), peers);
 const rows = Array.from(devices.values()).sort((a, b) =>
  Number(!!b.alias) - Number(!!a.alias) || a.kind.localeCompare(b.kind) ||
  Number(!!b.name) - Number(!!a.name) || (a.alias || a.name || a.ips[0] || a.id).localeCompare(b.alias || b.name || b.ips[0] || b.id, undefined, { numeric: true }));
 return { rows, peers, clients, byPeer };
}

function button(label, click, css) {
 return E('button', { type: 'button', 'class': 'cbi-button ' + (css || 'tsg-action'), click }, [label]);
}
function caption(value) { return E('div', { 'class': 'tsg-caption' }, [value]); }
function title(item) { return item.alias || item.name || item.ips[0] || item.id; }
function editor(p, item) {
 if (!p.writable || p.savingAlias || !p.aliasData?.revision) return;
 const revision = p.aliasData.revision, kind = item?.kind || 'lan', original = item?.alias || '';
 const feedback = E('p', { role: 'alert', 'class': 'tsg-danger' });
 const name = E('input', { type: 'text', id: 'tsg-alias-name', value: original, placeholder: item?.name || _('例如 客厅电视'), autocomplete: 'off' });
 const mac = E('input', { type: 'text', id: 'tsg-alias-mac', placeholder: '02:00:00:00:00:01', autocomplete: 'off', spellcheck: 'false' });
 const cancel = button(_('取消'), () => { if (!p.savingAlias) ui.hideModal(); });
 const save = button(_('保存别名'), () => submit(false), 'cbi-button-action important');
 const clear = button(_('清除别名'), () => {
  if (!original || p.savingAlias) return;
  if (clear.textContent === _('确认清除')) return submit(true);
  clear.textContent = _('确认清除');
  feedback.textContent = _('清除后将显示原设备名或地址。');
 }, 'tsg-action tsg-danger');
 function reset() { clear.textContent = _('清除别名'); feedback.textContent = ''; }
 async function submit(remove) {
  if (!p.writable || p.savingAlias || panel.isConnected === false) return;
  const id = item?.id || macAddress(mac.value), value = remove ? '' : name.value.replace(/^[\s\u200b]+|[\s\u200b]+$/gu, '');
  if (!id) { feedback.textContent = _('请输入有效的单播 MAC 地址。'); mac.focus(); return; }
  if (!item && p.aliasData.entries.some(r => r.kind === 'lan' && r.id === id)) {
   feedback.textContent = _('该设备已有别名，请在列表中编辑。'); return;
  }
  if (!remove && (!value || Array.from(value).length > 48 || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(name.value))) {
   feedback.textContent = _('请输入 1 到 48 个字符，不含控制字符。'); name.focus(); return;
  }
  if (value === original) { ui.hideModal(); return; }
  const inputs = [mac, name, clear, save, cancel];
  p.savingAlias = true;
  inputs.forEach(el => el.disabled = true);
  feedback.textContent = '';
  try {
   const data = unpack(await write({ revision, kind, id, name: value }));
   p.namesVersion++;
   p.aliasData = data;
   if (panel.isConnected !== false) ui.hideModal();
   p.renderRuntime();
   p.aliasPanel.message.textContent = remove ? _('别名已清除') : _('别名已保存');
  } catch (error) {
   feedback.textContent = error.message;
  } finally {
   p.savingAlias = false;
   inputs.forEach(el => el.disabled = false);
  }
 }
 name.addEventListener('input', reset);
 mac.addEventListener('input', reset);
 name.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(false); }
 });
 const panel = E('div', { 'class': 'tsg-app tsg-alias-editor' }, [
  ...(item ? [E('strong', {}, [item.name || item.ips[0] || _('未发现设备')]), caption([item.id, ...item.ips].join(' · '))]
   : [E('label', { for: mac.id }, [_('本地设备 MAC 地址')]), mac]),
  E('label', { for: name.id }, [_('设备别名')]), name,
  caption(_('仅在本网关的设备和访问权限页显示，保留原主机名和地址。')), feedback,
  E('div', { 'class': 'tsg-toolbar' }, [...(original ? [clear] : []), cancel, save])
 ]);
 ui.showModal(original ? _('编辑别名') : _('添加别名'), [panel]);
 (item ? name : mac).focus();
}

function panel(p) {
 const message = E('span', { role: 'status', 'class': 'tsg-caption' });
 const counter = E('span', { 'class': 'tsg-badge' });
 const total = E('span', { 'class': 'tsg-caption', role: 'status' });
 const results = E('div', { 'class': 'tsg-alias-results' });
 const search = E('input', { type: 'search', placeholder: _('搜索名称、IP 或 MAC'), 'aria-label': _('搜索设备') });
 const scope = E('select', { 'aria-label': _('筛选设备') }, [
  ['all', _('全部设备')], ['lan', _('本地设备')], ['peer', _('Tailnet 设备')], ['saved', _('已设别名')]
 ].map(([value, label]) => E('option', { value }, [label])));
 const add = button(_('添加别名'), () => editor(p), 'tsg-action tsg-add');
 const reload = button(_('刷新'), async () => {
  if (reload.disabled || p.savingAlias) return;
  reload.disabled = true;
  try { await p.refreshNames(); } finally { reload.disabled = false; }
 });
 const warning = E('div', { role: 'status', 'class': 'tsg-help' });
 const root = E('details', { 'class': 'tsg-disclosure tsg-aliases' }, [
  E('summary', {}, [E('strong', {}, [_('设备别名')]), counter, message]),
  caption(_('本地设备按 MAC 地址识别，Tailnet 设备按节点 ID 识别。别名独立保存。')),
  E('div', { 'class': 'tsg-toolbar tsg-alias-tools' }, [search, scope, reload, ...(p.writable ? [add] : [])]),
  warning, total, results
 ]);
 let rows = [], signature;
 function draw() {
  const query = search.value.trim().toLowerCase(), filter = scope.value;
  const visible = rows.filter(item => (filter === 'all' || filter === item.kind || (filter === 'saved' && item.alias)) &&
   [item.alias, item.name, item.id, ...item.ips].some(v => v.toLowerCase().includes(query)));
  total.textContent = visible.length ? _('显示 ') + visible.length + ' / ' + rows.length + _(' 台设备') : '';
  dom.content(results, visible.length ? visible.map(item => {
   const label = title(item), details = [item.id, ...item.ips].filter(v => v !== label);
   const action = button(item.alias ? _('编辑别名') : _('设置别名'), () => editor(p, item));
   action.setAttribute('aria-label', (item.alias ? _('编辑别名') : _('设置别名')) + ' · ' + label);
   action.disabled = !p.aliasData?.revision;
   return E('div', { 'class': 'tsg-alias-row' }, [
    E('span', { 'class': 'tsg-kind' }, [item.kind === 'lan' ? _('本地') : 'Tailnet']),
    E('div', {}, [E('strong', { dir: 'auto' }, [label]), ...(item.alias && item.name ? [caption(item.name)] : [])]),
    E('div', { 'class': 'tsg-alias-addr' }, [
     ...(!item.ips.length ? [caption(_('当前未发现'))] : []),
     ...details.map(ip => E('div', { 'class': 'tsg-address' }, [ip]))
    ]),
    ...(p.writable ? [action] : [])
   ]);
  }) : [caption(query ? _('没有匹配的设备。') : _('暂无设备。'))]);
 }
 function update(devices) {
  const saved = p.aliasData?.entries || [];
  counter.textContent = p.aliasData?.error ? _('读取失败') : _('已设置 ') + saved.length;
  warning.textContent = [p.aliasData?.error || '', p.noHints ? _('无法读取本地设备，仍可按 MAC 地址添加别名。') : ''].filter(Boolean).join(' ');
  add.disabled = !p.aliasData?.revision;
  const next = JSON.stringify([devices.rows, add.disabled]);
  if (signature === next) return;
  signature = next;
  rows = devices.rows;
  if (root.open) draw();
 }
 root.addEventListener('toggle', () => { if (root.open) draw(); });
 search.addEventListener('input', draw);
 scope.addEventListener('change', draw);
 return { root, update, message };
}

return baseclass.extend({ load, panel, editor, inventory, address, macAddress });
