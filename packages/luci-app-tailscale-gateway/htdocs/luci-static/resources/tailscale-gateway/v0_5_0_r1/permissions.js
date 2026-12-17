'use strict';
'require baseclass';
'require dom';
'require tailscale-gateway.v0_5_0_r1.aliases as aliases';

function note(message) { return E('div', { 'class': 'tsg-caption' }, [message]); }
function disclosure(title, body, extra) {
 return E('details', { 'class': 'tsg-disclosure ' + (extra || '') }, [E('summary', {}, [title]), ...body]);
}
function action(label, cb, extra) {
 return E('button', { type: 'button', 'class': 'cbi-button tsg-action ' + (extra || ''), click: cb }, [label]);
}
function host(address) {
 const [ip, bits] = address.split('/');
 return ip && ip !== '*' && (!bits || bits === (ip.includes(':') ? '128' : '32')) ? ip : null;
}
function scope(via) {
 if (via === ':auto') return _('自动识别');
 return via.startsWith('@') ? _('整个区域') + ' ' + via.slice(1) : via || _('待选出口');
}
function origin(src) { return src === '*' ? _('全部来源（*）') : src || _('待选来源'); }
function locked(p) { return !!(p.configBusy || !p.writable || (p.cfg.legacy && !p.cfg.managed)); }
function register(p, key, el) {
 el.disabled = locked(p);
 p.fields[key] = el;
 return el;
}

// The status report describes the saved configuration, never the draft.
// Join by identity so deleting or regrouping a row cannot move its warning.
function report(p) {
 const state = p.state || {};
 const stale = state.checked_at && Date.now() / 1000 - state.checked_at > 90;
 return stale || p.reportUnavailable ? {} : state.inbound || {};
}
const tuple = (source, target, via) => JSON.stringify([source, target, via]);
function checks(p, value) {
 const { access, node } = value, saved = p.cfg.value;
 const sameContext = access.subnet_access === saved.access.subnet_access &&
  access.interface === saved.access.interface && access.device === saved.access.device && access.zone === saved.access.zone &&
  JSON.stringify(node.advertise_routes) === JSON.stringify(saved.node.advertise_routes);
 const original = new Set((saved.access.inbound_rules || []).map(r => tuple(r.source, r.target, r.via)));
 const observed = new Map((report(p).rules || []).map(r => [tuple(r.source, r.target, r.configured), r]));
 return (access.inbound_rules || []).map(rule => {
  if (!access.subnet_access) return { state: 'disabled' };
  const key = tuple(rule.source, rule.target, rule.via);
  if (!sameContext || !original.has(key) || rule.via === ':auto') return { state: 'draft' };
  const row = observed.get(key);
  return row && row.state !== 'disabled' ? row : { state: 'unknown' };
 });
}
function issues(rows) {
 const mismatch = rows.filter(r => r.state === 'mismatch').length;
 const uncertain = rows.filter(r => r.state === 'unknown' || r.state === 'ambiguous').length;
 return [mismatch && mismatch + _(' 条出口不匹配'), uncertain && uncertain + _(' 条出口未验证')].filter(Boolean).join(' · ');
}
function egressText(row) {
 return [row.via, row.device && row.device !== row.via && row.device, row.zone && _('区域 ') + row.zone].filter(Boolean).join(' · ');
}
function warning(row) {
 if (row.state === 'mismatch') return _('出口不匹配') + (row.via ? _('，当前路由经 ') + egressText(row) : '');
 if (row.state === 'ambiguous') return _('出口未验证，存在多个候选');
 if (row.state === 'unknown') return _('出口未验证');
 return '';
}
function routeList(p, list) {
 const routes = new Map((report(p).routes || []).map(row => [row.target, row]));
 const published = p.settings.node.advertise_routes;
 const rows = published.map(target => {
  const row = routes.get(target);
  const changed = !p.cfg.value.node.advertise_routes.includes(target);
  const known = !changed && row?.state === 'detected' && row.via;
  const label = changed ? _('待预览') : known ? egressText(row) : warning(row || {}) || _('出口未验证');
  return E('div', { 'class': 'tsg-route' }, [
   E('span', { 'class': 'tsg-address' }, [target]),
   E('span', { 'class': known ? 'tsg-route-via' : changed ? 'tsg-help' : 'tsg-alert' },
    [label, ...(!changed && !known && row?.message ? [note(row.message)] : [])])
  ]);
 });
 dom.content(list, rows.length ? rows : [note(_('尚未配置发布网段，可在「路由与高级设置」中添加。'))]);
}

function egressPreview(plan, draft) {
 const items = [];
 const address = text => {
  const [ip, bits] = String(text || '').split('/');
  const single = ip.includes(':') ? '128' : '32';
  return aliases.address(ip) + (bits && bits !== single ? '/' + bits : '');
 };
 const normalized = plan.config?.access?.inbound_rules;
 for (const [i, rule] of (draft.access?.inbound_rules || []).entries()) {
  const row = plan.inbound?.rules?.[i];
  if (rule.via !== ':auto') {
   if (row && warning(row)) items.push(E('li', { 'class': 'tsg-alert' }, [
    origin(row.source), ' → ', row.target, ' · ', warning(row)
   ]));
   continue;
  }
  // Display only the server's planned interface, never a client-side guess
  // based on a published subnet or an older runtime report.
  const resolved = normalized?.[i] || row;
  if (!resolved?.via || resolved.via.startsWith('@') || resolved.via === ':auto' ||
      address(rule.source) !== address(resolved.source) || address(rule.target) !== address(resolved.target) ||
      typeof plan.egress_token !== 'string' || !plan.egress_token.trim())
   throw new Error(_('反向规则 ') + (i + 1) + _('：未能确认自动出口，请重新预览或手动选择接口。'));
  const via = row?.via === resolved.via ? egressText(row) : resolved.via;
  items.push(E('li', {}, [
   origin(rule.source), ' → ', rule.target, ' · ', _('自动识别，将保存为接口 '), E('strong', {}, [via])
  ]));
 }
 return items.length ? E('div', { 'class': 'tsg-egress-preview' }, [
  E('strong', {}, [_('反向授权出口')]), E('ul', { 'class': 'tsg-summary' }, items)
 ]) : null;
}

// Only individual addresses can have a device name. A name never replaces the
// IP in the editor or the payload. An unavailable host-hints RPC is harmless.
function endpoint(ip, names, fallback) {
 const single = host(ip), name = single && names.get(aliases.address(single));
 return E('div', { 'class': 'tsg-end' }, [
  E('span', { 'class': 'tsg-device-icon', 'aria-hidden': 'true' }),
  E('div', {}, [E('strong', {}, [name || single || fallback]), ...(name ? [note(single)] : [])])
 ]);
}

function checkList(p, key, label, choices) {
 const a = p.settings.access, original = p.cfg.value.access[key], options = new Map(choices);
 // A removed interface remains visible until the user explicitly unchecks it.
 for (const name of original) if (!options.has(name)) options.set(name, name + _('（已失效）'));
 const order = Array.from(new Set(original.concat(Array.from(options.keys()))));
 const items = Array.from(options, ([name, title]) => {
  const id = 'access.' + key + '.' + name;
  const box = register(p, id, E('input', { type: 'checkbox', checked: a[key].includes(name) ? '' : null }));
  box.addEventListener('change', () => {
   if (locked(p) || p.fields[id] !== box) return;
   a[key] = order.filter(v => v === name ? box.checked : a[key].includes(v));
   p.draftChanged();
  });
  return E('label', { 'class': 'tsg-choice' }, [box, E('span', {}, [title])]);
 });
 return E('div', { 'class': 'tsg-option', role: 'group', 'aria-label': label }, [
  E('strong', {}, [label]), E('div', { 'class': 'tsg-choices' }, items.length ? items : [note(_('没有可选的接口'))])
 ]);
}

// Store explicit pairs. Selecting two LANs and two remote sites must never
// imply permission to preserve the source across all four combinations.
function sitePairs(p) {
 const { access, node } = p.settings;
 const pairs = access.site_pairs, saved = p.cfg.value.access.site_pairs;
 const badge = E('span', { 'class': 'tsg-badge' }), rows = E('div'), hint = note('');
 const select = key => register(p, 'site.' + key, E('select', { id: 'tsg-site-' + key }));
 const local = select('local'), remote = select('remote');
 const add = register(p, 'site.add', action(_('添加配对'), () => {
  if (locked(p) || p.fields['site.add'] !== add) return;
  p.updateSitePairs();
  if (add.disabled) return;
  pairs.push(local.value + ' ' + remote.value);
  p.draftChanged();
  local.focus();
 }, 'tsg-add'));
 const field = (input, title) => E('div', {}, [E('label', { for: input.id }, [title]), input]);
 const box = disclosure(E('span', { 'class': 'tsg-group-name' }, [
  E('strong', {}, [_('Site-to-Site · 保留真实 IP')]), badge
 ]), [
  note(_('从本地发往配对远端网段的新连接将保留来源 IPv4 地址。访问其他远端子网和 Tailnet 节点仍使用 SNAT。')),
  rows,
  E('div', { 'class': 'tsg-rule-editor tsg-site-editor' }, [
   field(local, _('本地发布网段')), field(remote, _('远端目标网段')), add
  ]),
  hint,
  note(_('双向互访时，请在对端反向添加配对。在 Tailscale 控制台批准两端的路由，并检查 ACL、回程路由和反向授权。'))
 ]);
 p.showSiteError = () => {
  p.selectDirection('outbound');
  box.open = true;
 };
 const fill = (el, options, prompt) => {
  const selected = el.value;
  dom.content(el, [E('option', { value: '' }, [prompt])].concat(
   Array.from(options, ([value, label]) => E('option', { value }, [label]))));
  el.value = options.has(selected) ? selected : '';
 };
 let previous;
 p.updateSitePairs = () => {
  const state = p.state || {}, sub = state.subnets || {}, now = Date.now() / 1000;
  const current = !p.reportUnavailable && now - (state.checked_at || 0) <= 90;
  const localOptions = new Map(), remoteOptions = new Map();
  for (const name of access.sources) for (const cidr of state.source_networks?.[name] || [])
   if (node.advertise_routes.includes(cidr)) localOptions.set(cidr, cidr + ' · ' + name);
  if (current && sub.state === 'ok' && now - (sub.checked_at || 0) <= (sub.poll_seconds || 300) * 2 + 30)
   for (const r of sub.rows || []) if (r.state === 'ready' && sub.applied?.includes(r.cidr))
    remoteOptions.set(r.cidr, [r.cidr, ...(r.peers || [])].join(' · '));
  const enabled = access.remote_enabled && node.accept_routes;
  const signature = JSON.stringify([pairs, enabled, current, state.site_issues, [...localOptions], [...remoteOptions]]);
  if (signature !== previous) {
   previous = signature;
   fill(local, localOptions, _('选择本地网段'));
   fill(remote, remoteOptions, _('选择远端网段'));
   for (const k of Object.keys(p.fields)) if (k.startsWith('site.remove.')) delete p.fields[k];
   badge.textContent = pairs.length ? pairs.length + _(' 对网段') : _('未配置');
   dom.content(rows, pairs.map((pair, i) => {
    const [src, dst] = pair.split(' '), label = src + ' → ' + dst, key = 'site.remove.' + i;
    const issue = !enabled ? _('远端转发已关闭') : !current ? _('状态待刷新') :
     !localOptions.has(src) ? _('请检查来源接口和本机发布网段') :
     !remoteOptions.has(dst) ? _('远端路由未就绪') : state.site_issues?.[src] || '';
    const remove = register(p, key, action(_('移除'), () => {
     if (locked(p) || p.fields[key] !== remove) return;
     pairs.splice(i, 1); p.draftChanged();
     (p.fields[key] || p.fields['site.remove.' + (i - 1)] || local).focus();
    }, 'tsg-danger'));
    remove.setAttribute('aria-label', _('移除配对 ') + label);
    return E('div', { 'class': 'tsg-site-row' }, [
     E('strong', { 'class': 'tsg-address' }, [label]),
     E('span', { 'class': issue ? 'tsg-alert' : 'tsg-help' }, [issue || (saved.includes(pair) ? _('已配置') : _('待应用'))]), remove
    ]);
   }));
  }
  const reason = !enabled ? _('请先开启自动放行远端子网。') :
   !current ? _('请等待网关刷新状态。') :
   !localOptions.size ? _('请在「路由与高级设置」发布所选来源接口的 IPv4 网段。') :
   !remoteOptions.size ? _('请在「远端子网状态」确认对端路由已放行。') :
   pairs.length >= 32 ? _('最多添加 32 对网段。') : '';
  const duplicate = pairs.includes(local.value + ' ' + remote.value);
  hint.textContent = reason || (duplicate ? _('已添加这对网段。') : '');
  hint.hidden = !hint.textContent;
  local.disabled = remote.disabled = locked(p) || !!reason;
  add.disabled = local.disabled || duplicate || !localOptions.has(local.value) || !remoteOptions.has(remote.value);
 };
 for (const input of [local, remote]) input.addEventListener('change', () => { if (p.fields['site.add'] === add) p.updateSitePairs(); });
 p.updateSitePairs();
 return box;
}

function grants(p, interfaces, zones) {
 const rules = p.settings.access.inbound_rules;
 let names = aliases.inventory(p), refreshRows = [], showChecks = [], routeSignature;
 const routes = E('div', { 'class': 'tsg-routes' });
 const originalSnat = new Map(rules.map(r => [r, !!r.snat]));
 const container = E('div', { 'class': 'tsg-grants' }), openRows = new Set(), openGroups = new Set();
 const dests = E('datalist', { id: 'tsg-inbound-targets' });
 const opts = map => Array.from(map, ([value, label]) => E('option', { value, label }));
 p.updateInboundTargets = () => dom.content(dests, opts(names.clients).concat(p.settings.node.advertise_routes.map(value => E('option', { value }))));
 p.updateInboundTargets();
 const sources = E('datalist', { id: 'tsg-inbound-peers' });
 const updateSources = () => dom.content(sources, opts(names.peers).concat(E('option', { value: '*', label: _('全部来源') })));
 updateSources();
 // Refresh labels only. Rebuilding the form would lose focus and draft state.
 p.updateGrantNames = () => {
  names = aliases.inventory(p);
  updateSources(); p.updateInboundTargets();
  refreshRows.forEach(refresh => refresh());
 };
 const exits = [[':auto', scope(':auto')]].concat(interfaces, zones.map(z => ['@' + z.name, scope('@' + z.name)]));
 const valid = el => !locked(p) && p.settings.access.inbound_rules === rules && el.disabled !== true;
 function row(i) {
  const rule = rules[i], key = 'grant.' + i + '.', id = 'tsg-grant-' + i + '-';
  const field = (k, label, placeholder) => {
   const value = rule[k];
   const input = k === 'via' ? E('select', { id: id + k }, exits.map(([v, name]) =>
    E('option', { value: v, selected: value === v ? '' : null }, [name])))
    : E('input', { id: id + k, type: 'text', spellcheck: 'false', placeholder, value, list: k === 'source' ? sources.id : dests.id });
   if (k === 'via' && !exits.some(([v]) => v === value))
    input.appendChild(E('option', { value, selected: '' }, [value + _('（已失效）')]));
   const change = () => {
    if (!valid(input) || p.fields[key + k] !== input || rule[k] === input.value.trim()) return;
    rule[k] = input.value.trim(); refresh(); p.draftChanged();
   };
   input.addEventListener('change', change); input.addEventListener('input', change);
   return E('div', {}, [E('label', { for: id + k }, [label]), register(p, key + k, input)]);
  };
  const path = E('div', { 'class': 'tsg-path' });
  const snat = register(p, key + 'snat', E('input', {
   id: id + 'snat', type: 'checkbox', checked: rule.snat ? '' : null, 'class': 'tsg-toggle', 'aria-describedby': id + 'help'
  }));
  const help = E('div', { id: id + 'help', 'class': 'tsg-caption' });
  const toggle = action(openRows.has(rule) ? _('收起') : _('详情'), () => {
   if (openRows.has(rule)) openRows.delete(rule); else openRows.add(rule);
   draw();
   if (openRows.has(rule)) p.fields[key + 'source'].focus();
  });
  toggle.setAttribute('aria-expanded', String(openRows.has(rule)));
  toggle.setAttribute('aria-controls', id + 'editor');
  function refresh() {
   const pair = origin(rule.source) + ' → ' + rule.target;
   dom.content(path, [
    endpoint(rule.source, names.peers, origin(rule.source)),
    E('span', { 'class': 'tsg-hop' }, [scope(rule.via), E('span', {}, ['→'])]),
    endpoint(rule.target, names.clients, rule.target || _('待选目标'))
   ]);
   snat.setAttribute('aria-label', pair + ' SNAT');
   toggle.setAttribute('aria-label', pair + ' · ' + (openRows.has(rule) ? _('收起') : _('详情')));
   help.textContent = (rule.snat ? _('目标设备将看到网关出口地址，回复经本网关返回。') :
    _('保留来源地址。目标也运行 Tailscale 时，回包可能绕过本网关。')) +
    (rule.source === '*' ? _(' 来源为 * 时，SNAT 仅转换 Tailnet 节点地址。') : '');
  }
  snat.addEventListener('change', () => {
   if (!valid(snat) || p.fields[key + 'snat'] !== snat || !!rule.snat === snat.checked) return;
   rule.snat = snat.checked; refresh(); p.draftChanged();
   help.hidden = editor.hidden && rule.snat === !!originalSnat.get(rule);
  });
  const remove = register(p, key + 'remove', action(_('移除授权'), () => {
   if (!valid(remove) || p.fields[key + 'remove'] !== remove) return;
   openRows.delete(rule); rules.splice(i, 1); draw(); p.draftChanged();
  }, 'tsg-danger'));
  const editor = E('div', { id: id + 'editor', 'class': 'tsg-rule-editor' }, [
   field('source', _('Tailnet 来源'), _('节点地址、网段或 *')),
   field('via', _('本地出口')),
   field('target', _('本地目标'), _('设备地址或发布的网段')), remove
  ]);
  editor.hidden = !openRows.has(rule);
  help.hidden = editor.hidden && !!rule.snat === !!originalSnat.get(rule);
  const message = E('span');
  const fix = register(p, key + 'fix', action(_('改用自动识别'), () => {
   if (!valid(fix) || fix.hidden || p.fields[key + 'fix'] !== fix) return;
   // Request a fresh route in the authenticated preview. Never copy a
   // periodically sampled interface into an authorization.
   rule.via = ':auto'; p.fields[key + 'via'].value = rule.via;
   refresh(); p.draftChanged();
   (editor.hidden ? toggle : p.fields[key + 'via']).focus();
  }));
  fix.setAttribute('id', id + 'fix');
  const detail = E('div', { id: id + 'egress', 'class': 'tsg-egress' }, [message, fix]);
  showChecks[i] = row => {
   const issue = row.state === 'mismatch' && row.message ? _('出口不匹配') : warning(row);
   const pending = rule.via === ':auto' ? _('查看变更时识别出口，确认后保存为固定接口。') :
    row.state === 'draft' ? _('请在变更预览中核对出口。') : '';
   const text = issue ? [issue, row.message].filter(Boolean).join(' · ') : pending;
   if (message.textContent !== text) message.textContent = text;
   message.setAttribute('class', issue ? 'tsg-alert' : 'tsg-help');
   detail.hidden = !text;
   fix.hidden = !p.writable || row.state !== 'mismatch' || !row.via;
  };
  refreshRows.push(refresh);
  refresh();
  return E('div', { 'class': 'tsg-grant', 'data-index': i }, [
   E('div', { 'class': 'tsg-flow' }, [path, E('div', { 'class': 'tsg-actions' }, [
    E('label', { 'class': 'tsg-choice', for: id + 'snat' }, [snat, 'SNAT']), toggle
   ])]), detail, editor, help
  ]);
 }
 let counts = [];
 const total = note('');
 p.updateEgress = () => {
  const signature = JSON.stringify([p.settings.node.advertise_routes, report(p).routes]);
  if (signature !== routeSignature) { routeList(p, routes); routeSignature = signature; }
  const results = checks(p, p.settings);
  results.forEach((row, i) => showChecks[i](row));
  const devices = rules.filter(r => host(r.source) && host(r.target)).length;
  const networks = rules.filter(r => r.target && !host(r.target)).length;
  total.textContent = devices + _(' 条设备规则 · ') + (networks === rules.length - devices ?
   networks + _(' 条网段规则') : (rules.length - devices) + _(' 条其他规则'));
  for (const { ids, badge, title, via, key, alert } of counts) {
   const first = rules[ids[0]];
   const editing = ids.some(i => JSON.stringify([rules[i].source, rules[i].via]) !== key);
   title.textContent = editing ? _('正在编辑授权范围') : origin(first.source);
   via.textContent = editing ? _('收起详情后重新分组') : scope(first.via);
   const count = ids.filter(i => rules[i].snat).length;
   const networks = ids.every(i => rules[i].target && !host(rules[i].target));
   badge.textContent = ids.length + (networks ? _(' 条网段规则') : _(' 条规则')) + (count ? ' · SNAT ' + count : '');
   alert.textContent = issues(ids.map(i => results[i]));
   alert.hidden = !alert.textContent;
  }
 };
 // Group only for display. Resource IDs and migration previews depend on
 // preserving every row's original index in access.inbound_rules.
 function draw() {
  for (const k of Object.keys(p.fields)) if (k.startsWith('grant.')) delete p.fields[k];
  const groups = new Map(), individual = [], networks = [];
  counts = []; refreshRows = []; showChecks = [];
  rules.forEach((r, i) => {
   if (!r.source || !r.target || !r.via || (host(r.target) && host(r.source))) individual.push(i);
   else {
    const k = JSON.stringify([r.source, r.via]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
   }
  });
  for (const [k, ids] of groups) {
   if (ids.length === 1) { networks.push(row(ids[0])); continue; }
   const badge = E('span', { 'class': 'tsg-badge' }), title = E('strong'), via = E('span');
   const alert = E('span', { 'class': 'tsg-alert' });
   const box = disclosure(E('span', { 'class': 'tsg-group-name' }, [title, via, alert, badge]), ids.map(row), 'tsg-group');
   counts.push({ ids, badge, title, via, alert, key: k });
   box.open = openGroups.has(k) || ids.some(i => openRows.has(rules[i]));
   box.addEventListener('toggle', () => {
    if (!container.contains(box)) return;
    if (box.open) openGroups.add(k); else openGroups.delete(k);
   });
   networks.push(box);
  }
  const add = register(p, 'grant.add', action(_('添加授权'), () => {
   if (!valid(add) || p.fields['grant.add'] !== add) return;
   const r = { source: '', via: ':auto', target: '', snat: false };
   openRows.add(r); rules.push(r); draw(); p.draftChanged();
   p.fields['grant.' + (rules.length - 1) + '.source'].focus();
  }, 'tsg-add'));
  dom.content(container, [
   E('div', { 'class': 'tsg-grant-head' }, [
    total, add
   ]),
   ...individual.map(row), ...networks,
   rules.length ? null : note(_('尚未添加反向授权。')),
   ...(openRows.size ? [note(_('每行单独放行。来源可填节点 IP、网段或 *（所有来源），目标须在已发布的子网内。'))] : [])
  ].filter(Boolean));
  p.updateEgress();
 }
 p.showInboundError = i => {
  if (!rules[i]) return;
  p.selectDirection('inbound');
  openRows.add(rules[i]); draw();
  const input = p.fields['grant.' + i + '.source'];
  input.focus();
 };
 draw();
 return E('div', {}, [sources, dests, E('strong', {}, [_('发布网段与本地出口')]), routes, container]);
}

return baseclass.extend({
 egressPreview,
 overview: function(p) {
  const value = p.cfg.value;
  const count = (value.access.inbound_rules || []).length;
  const status = value.access.subnet_access ? issues(checks(p, value)) : _('已关闭');
  return [_('已配置 ') + count + _(' 条'), status].filter(Boolean).join(' · ');
 },
 validate: function(value) {
  const { access, node } = value;
  if ((access.remote_enabled || access.lan_enabled) && !access.sources.length)
   return _('请在「本地访问 Tailnet」至少选择一个来源接口。');
  if (access.site_pairs?.length && (!access.remote_enabled || !node.accept_routes))
   return _('关闭远端子网转发前，请先在「本地访问 Tailnet」移除 Site-to-Site 配对。');
  if (access.lan_enabled && !access.targets.length)
   return _('请在「访问范围与例外」填写 Tailnet 目标网段。');
  if (access.subnet_access && !access.inbound_rules.length)
   return _('请添加授权，或关闭反向授权。');
  if (access.inbound_rules.some(r => !r.source || !r.target || !r.via))
   return _('请在「Tailnet 访问本地」补全来源、出口和目标。');
  if (node.advertise_exit && !access.internet_zones.length)
   return _('请在「路由与高级设置」选择互联网出口区域。');
  return '';
 },
 build: function(p, interfaces) {
  const f = p.field.bind(p), zones = p.cfg.zones.filter(z => z.name !== p.settings.access.zone);
  const inbound = E('div', { id: 'tsg-inbound', 'class': 'tsg-direction' }, [
   f('access', 'subnet_access', _('允许 Tailnet 访问本地'), 'bool', _('关闭时仅保留设置。应用后撤销这些放行和配套 SNAT。')),
   ...(p.cfg.legacy_inbound ? [note(_('以下为旧版授权。请核对全部来源和整个区域的授权范围，应用后独立保存。'))] : []),
   grants(p, interfaces, zones)
  ]);
  p.remoteStatus = E('div');
  const outbound = E('div', { id: 'tsg-outbound', 'class': 'tsg-direction' }, [
   f('access', 'lan_enabled', _('允许访问 Tailnet 节点'), 'bool', _('使用 IPv4 转发和 SNAT，远端看到网关身份。')),
   checkList(p, 'sources', _('本地来源接口'), interfaces),
   note(_('所选接口同时用于访问 Tailnet 节点和远端子网。')),
   f('access', 'remote_enabled', _('自动放行远端子网'), 'bool', _('同时接受远端路由。默认使用 SNAT，可在 Site-to-Site 中按网段保留真实 IP。')),
   f('node', 'accept_routes', _('接受远端子网路由'), 'bool', _('关闭时也会关闭自动放行。')),
   ...(Array.isArray(p.settings.access.site_pairs) ? [sitePairs(p)] : []),
   disclosure(_('远端子网状态'), [p.remoteStatus]),
   disclosure(_('访问范围与例外'), [
    f('access', 'targets', _('Tailnet 目标网段'), 'list', _('每行一个 CIDR，须位于 100.64.0.0/10 内。')),
    f('access', 'remote_exclude', _('额外排除网段'), 'list', _('每行一个 IPv4 CIDR。与排除网段或本地路由重叠时，整条远端路由不自动放行。'))
   ])
  ]);
  const panels = { inbound, outbound }, buttons = {};
  function select(key) {
   p.direction = key;
   for (const [name, panel] of Object.entries(panels)) {
    panel.hidden = name !== key;
    buttons[name].setAttribute('aria-pressed', String(name === key));
   }
  }
  const nav = E('div', { 'class': 'tsg-tabs', role: 'group', 'aria-label': _('访问方向') },
   Object.entries(panels).map(([key, panel]) => {
    buttons[key] = E('button', {
     type: 'button', 'data-tab': key, 'aria-controls': panel.id, click: () => select(key)
    }, [key === 'inbound' ? _('Tailnet 访问本地') : _('本地访问 Tailnet')]);
    return buttons[key];
   }));
  p.selectDirection = select;
  select(p.direction || 'inbound');
  const routes = disclosure(_('路由与高级设置'), [
   f('node', 'advertise_routes', _('本机发布的子网'), 'list', _('每行一个 CIDR。发布后仍需控制台批准，新增网段需单独授权。')),
   f('access', 'router_access', _('允许 Tailnet 访问路由器服务'), 'bool', _('只控制对网关本机的入站访问。')),
   f('node', 'advertise_exit', _('提供 Exit Node'), 'bool', _('发布的子网仍按反向规则授权。互联网出口沿用区域的 IPv4 NAT，插件维护 IPv6 NAT。')),
   checkList(p, 'internet_zones', _('互联网出口区域'), zones.map(z => [z.name, z.name])),
   f('access', 'local_routes', _('优先使用本地路由的网段'), 'list', _('每行一个网段，请检查是否与 Tailnet 路由重叠。')),
   disclosure(_('Tailscale 接口与防火墙区域'), [
    f('access', 'interface', _('逻辑接口'), 'text'), f('access', 'device', _('网络设备'), 'text'), f('access', 'zone', _('专用防火墙区域'), 'text')
   ])
  ]);
  return [nav, inbound, outbound, routes];
 }
});
