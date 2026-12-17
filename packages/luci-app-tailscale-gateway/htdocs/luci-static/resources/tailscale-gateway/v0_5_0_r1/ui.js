'use strict';
'require baseclass';
'require rpc';
'require ui';
'require poll';
'require dom';
'require tailscale-gateway.v0_5_0_r1.permissions as permissions';
'require tailscale-gateway.v0_5_0_r1.summary as summary';
'require tailscale-gateway.v0_5_0_r1.aliases as aliases';

const call = (name, params) => rpc.declare({ object: 'luci.tailscale_gateway', method: name, params: params || [], expect: { '': {} }, reject: true });
const status = call('status'), config = call('config'), plan = call('plan', ['data']), releasePlan = call('release_plan', ['data']);
const jobStatus = call('job_status', ['id']), getLogs = call('logs');
const writes = {};
['apply', 'release', 'node_action', 'dns_sync', 'subnet_sync', 'diagnose', 'rollback', 'recover'].forEach(k => writes[k] = call(k, ['data']));
const unwrap = r => { if (!r.ok) throw new Error(r.error || _('操作失败')); return r.data; };
const text = x => x == null || x === '' ? '—' : String(x);
const when = x => x ? new Date(x * 1000).toLocaleString() : _('尚无记录');
const bytes = x => { if (x == null) return '—'; let n = Number(x), units = ['B', 'KiB', 'MiB', 'GiB'], i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return n.toFixed(i ? 1 : 0) + ' ' + units[i]; };
const clone = x => JSON.parse(JSON.stringify(x));
const configActions = ['apply', 'release', 'rollback', 'recover'];
const labels = { overview: _('概览'), node: _('设备'), uplink: _('上联策略'), access: _('访问权限'), dns: _('DNS'), diagnostics: _('诊断与日志') };
const descriptions = {
 uplink: _('Tailscale 传输和 Exit Node 流量共用优先上联；普通流量继续使用系统路由。'),
 dns: _('将 MagicDNS 和 Split DNS 同步为条件转发，保留现有默认 DNS 上游。'),
 diagnostics: _('这些检查从路由器发起；客户端到目标的完整路径需要另行实测。')
};
function notice(s, error) { return E('p', { 'class': error ? 'alert-message error' : 'alert-message notice', role: error ? 'alert' : 'status' }, [s]); }
function button(label, fn, primary, disabled) {
 return E('button', { type: 'button', 'class': 'cbi-button ' + (primary ? 'cbi-button-action important' : ''), disabled: disabled ? '' : null, click: ui.createHandlerFn(null, fn) }, [label]);
}
function table(headers, rows) {
 return E('div', { 'class': 'tsg-table' + (headers.length > 3 ? ' tsg-wide' : ''), tabindex: headers.length > 3 ? '0' : null }, [E('table', { 'class': 'table' }, [
  E('thead', {}, [E('tr', { 'class': 'tr table-titles' }, headers.map(h => E('th', { 'class': 'th', scope: 'col' }, [h])))]),
  E('tbody', {}, rows.length ? rows.map(row => E('tr', { 'class': 'tr' }, row.map(cell => E('td', { 'class': 'td' }, [cell instanceof Node ? cell : text(cell)])))) : [E('tr', {}, [E('td', { colspan: headers.length }, [_('暂无记录')])])])
 ])]);
}
function facts(rows) { return table([_('项目'), _('当前状态')], rows); }
function section(title, children) { return E('section', { 'class': 'cbi-section tsg-section' }, [E('h3', {}, [title])].concat(children.filter(x => x != null))); }
function link(page, label) {
 const advanced = ['dns', 'memory', 'uplink', 'diagnostics'].includes(page);
 const href = L.url('admin/services/tailscale-gateway/' + (advanced ? 'advanced' : page));
 return E('a', { href: href + (advanced ? '#' + page : '') }, [label]);
}
function fold(label, children) {
 return E('details', { 'class': 'tsg-disclosure' }, [E('summary', {}, [label]), ...children]);
}
async function copy(value) {
 let copied = false;
 try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(value); copied = true; } } catch (_) { /* Use explicit fallback. */ }
 if (!copied) {
  const input = E('textarea', { 'class': 'tsg-copy', 'aria-label': _('待复制文本') }, [value]);
  document.body.appendChild(input); input.select();
  try { copied = document.execCommand('copy') === true; } catch (_) { copied = false; }
  input.remove();
 }
 if (copied) ui.addNotification(null, E('p', {}, [_('已复制')]), 'info');
 else {
  const input = E('input', { type: 'text', readonly: '', value });
  ui.showModal(_('请手动复制'), [E('p', {}, [_('浏览器没有允许自动复制，请选择下方文本复制。')]), input, button(_('关闭'), () => ui.hideModal())]);
  input.focus(); input.select();
 }
}
function copyable(value) {
 return E('span', { 'class': 'tsg-inline' }, [E('span', { 'class': 'tsg-address' }, [text(value)]), ...(value ? [button(_('复制'), () => copy(value))] : [])]);
}

return baseclass.extend({
 page: function(kind) {
  const showNames = kind === 'access' || kind === 'node';
  return {
   handleSaveApply: null, handleSave: null, handleReset: null,
   load: function() { return Promise.all([status().then(unwrap), config().then(unwrap), showNames ? aliases.load() : null]); },
   render: function(data) {
    this.namesVersion = 0;
    this.kind = kind; this.setNames(data[2]); this.state = data[0]; this.cfg = data[1]; this.settings = clone(this.cfg.value);
    this.writable = L.hasViewPermission() !== false; this.dirty = false; this.busy = false; this.fields = {};
    this.configBusy = false; this.draftVersion = 0; this.previewSequence = 0;
    this.root = E('div', { 'class': 'tsg-app tsg-' + kind });
    this.runtime = E('div', { 'aria-live': 'polite' });
    this.preview = E('div', { 'aria-live': 'polite' });
    this.jobOutput = E('div', { 'aria-live': 'polite' });
    this.saved = E('span', { 'class': 'tsg-help', role: 'status' }, [_('配置已加载')]);
    if (!this.embedded) this.root.appendChild(E('h2', {}, [E('span', { 'class': 'tsg-brand' }, [_('Tailscale 网关')]), labels[kind]]));
    if (descriptions[kind]) this.root.appendChild(E('p', { 'class': 'tsg-intro' }, [descriptions[kind]]));
    if (!this.writable) this.root.appendChild(notice(_('当前为只读权限。')));
    this.root.appendChild(this.runtime);
    if (kind === 'node') {
     this.aliasPanel = aliases.panel(this);
     this.peerList = E('div');
     this.root.appendChild(this.aliasPanel.root);
     this.root.appendChild(this.peerList);
    }
    this.form = E('div', { 'class': 'tsg-fields' });
    this.buildForm(); this.root.appendChild(this.form);
    if (kind !== 'diagnostics' && (kind !== 'overview' || !this.cfg.managed)) {
     this.previewButton = button(this.cfg.managed ? _('查看变更') : _('预览接管当前配置'), () => this.previewChanges(), true, !this.writable);
     this.reloadButton = button(_('重新加载'), () => this.reloadConfig());
     this.savebar = E('div', { 'class': 'tsg-toolbar tsg-savebar' }, [this.saved, this.reloadButton, this.previewButton]);
     this.root.appendChild(this.savebar);
     this.updateActions();
    }
    this.root.appendChild(this.preview); this.root.appendChild(this.jobOutput);
    this.renderRuntime();
    if (!this.embedded) poll.add(() => this.refresh(), 15);
    const pending = sessionStorage.getItem('tsg-job');
    if (pending && this.writable) this.watchJob(pending);
    if (this.embedded) return this.root;
    window.addEventListener('beforeunload', event => {
     if (this.dirty) { event.preventDefault(); event.returnValue = ''; }
    });
    return E('div', {}, [E('link', { rel: 'stylesheet', href: L.resource('tailscale-gateway/style.css') + '?v=0.5.0-r1' }), this.root]);
   },
   setNames: function(result) {
    if (!result) return;
    this.hostHints = result.hints;
    this.aliasData = result.data;
    this.noHints = result.noHints;
    this.namesChecked = Date.now();
   },
   refreshNames: async function() {
    if (!showNames || this.savingAlias) return;
    const version = ++this.namesVersion, result = await aliases.load();
    if (this.savingAlias || version !== this.namesVersion) return;
    this.setNames(result);
    if (this.updateGrantNames) this.updateGrantNames();
    if (this.aliasPanel) this.aliasPanel.message.textContent = '';
    this.renderRuntime();
   },
   refresh: async function() {
    try {
     this.state = unwrap(await status());
     this.reportUnavailable = false;
     this.renderRuntime();
     if (showNames && Date.now() - this.namesChecked > 60000 && !document.hidden) await this.refreshNames();
    }
    catch (e) {
     this.reportUnavailable = true;
     this.updateEgress?.();
     this.updateSitePairs?.();
     dom.content(this.runtime, notice(_('无法刷新状态：') + e.message, true));
    }
   },
   setConfigBusy: function(active) {
    this.configBusy = active;
    Object.values(this.fields).forEach(input => { input.disabled = active || !this.writable || (this.cfg.legacy && !this.cfg.managed); });
    this.updateSitePairs?.();
    this.updateActions();
    if (this.reloadButton) this.reloadButton.disabled = active;
   },
   updateActions: function() {
    if (!this.previewButton) return;
    const problem = kind === 'access' ? permissions.validate(this.settings) : '';
    if (this.savebar) this.savebar.hidden = kind === 'overview' && this.cfg.managed;
    this.previewButton.disabled = !!(this.busy || this.configBusy || !this.writable || problem);
    this.saved.textContent = problem || (this.dirty ? _('有未应用的修改') : _('配置已加载'));
    this.saved.setAttribute('class', problem ? 'tsg-danger' : 'tsg-help');
   },
   reloadConfig: async function(discard, fromJob) {
    if (this.configBusy && !fromJob) return;
    if (this.dirty && !discard) {
     ui.showModal(_('放弃未应用的修改？'), [E('p', {}, [_('重新加载将恢复路由器当前配置。')]), E('div', { 'class': 'tsg-toolbar' }, [button(_('取消'), () => ui.hideModal()), button(_('重新加载'), async () => { ui.hideModal(); await this.reloadConfig(true); }, true)])]);
     return;
    }
    const version = this.draftVersion, namesVersion = this.namesVersion;
    const [next, labels] = await Promise.all([config().then(unwrap), showNames && this.runtime ? aliases.load() : null]);
    if (version !== this.draftVersion) return;
    if (this.namesVersion === namesVersion && !this.savingAlias) this.setNames(labels);
    this.cfg = next; this.settings = clone(this.cfg.value); this.fields = {}; this.dirty = false;
    this.draftVersion++; this.previewSequence++;
    if (this.previewButton) this.previewButton.textContent = this.cfg.managed ? _('查看变更') : _('预览接管当前配置');
    dom.content(this.form, []); this.buildForm(); dom.content(this.preview, []); this.updateActions();
    if (this.reloadButton) this.reloadButton.textContent = _('重新加载');
    if (this.runtime) this.renderRuntime();
   },
   draftChanged: function() {
    this.dirty = JSON.stringify(this.settings) !== JSON.stringify(this.cfg.value); this.draftVersion++; this.previewSequence++;
    this.updateEgress?.();
    this.updateSitePairs?.();
    if (this.reloadButton) this.reloadButton.textContent = this.dirty ? _('放弃修改') : _('重新加载');
    this.updateActions(); dom.content(this.preview, []);
    if (!this.busy) dom.content(this.jobOutput, []);
   },
   field: function(group, key, label, type, hint, choices) {
    const value = this.settings[group][key], fieldId = 'tsg-' + group + '-' + key;
    let input;
    if (type === 'select') {
     input = E('select', { id: fieldId }, choices.map(([v, name]) => E('option', { value: v, selected: value === v ? '' : null }, [name])));
    } else if (type === 'list') input = E('textarea', { id: fieldId, rows: Math.max(2, Math.min(5, value.length)), spellcheck: 'false' }, [value.join('\n')]);
    else input = E('input', { id: fieldId, type: type === 'bool' ? 'checkbox' : type, checked: type === 'bool' && value ? '' : null, value: type === 'bool' ? null : value, spellcheck: 'false' });
    input.disabled = this.configBusy || !this.writable || (this.cfg.legacy && !this.cfg.managed);
    if (hint) input.setAttribute('aria-describedby', fieldId + '-hint');
    const changed = () => {
     if (input.disabled || this.fields[group + '.' + key] !== input) return;
     const next = type === 'bool' ? input.checked : type === 'number' ? Number(input.value) : type === 'list' ? input.value.split(/[\n,]+/).map(x => x.trim()).filter(Boolean) : input.value;
     if (JSON.stringify(next) === JSON.stringify(this.settings[group][key])) return;
     this.settings[group][key] = next;
     if (group === 'access' && key === 'remote_enabled' && input.checked) {
      this.settings.node.accept_routes = true;
      if (this.fields['node.accept_routes']) this.fields['node.accept_routes'].checked = true;
     }
     if (group === 'node' && key === 'accept_routes' && !input.checked) {
      this.settings.access.remote_enabled = false;
      if (this.fields['access.remote_enabled']) this.fields['access.remote_enabled'].checked = false;
     }
     if (group === 'node' && key === 'advertise_routes') this.updateInboundTargets();
     this.draftChanged();
    };
    input.addEventListener('change', changed); input.addEventListener('input', changed);
    this.fields[group + '.' + key] = input;
    if (type === 'bool') {
     input.setAttribute('class', 'tsg-toggle');
     const content = [E('label', { for: fieldId }, [label])];
     if (hint) content.push(E('div', { 'class': 'tsg-caption', id: fieldId + '-hint' }, [hint]));
     return E('div', { 'class': 'tsg-switch-row' }, [E('div', {}, content), input]);
    }
    const body = [input];
    if (hint) body.push(E('div', { 'class': 'cbi-value-description', id: fieldId + '-hint' }, [hint]));
    return E('div', { 'class': 'cbi-value' }, [E('label', { 'class': 'cbi-value-title', for: fieldId }, [label]), E('div', { 'class': 'cbi-value-field' }, body)]);
   },
   buildForm: function() {
    const f = this.field.bind(this), sections = [], ifaces = this.cfg.interfaces.filter(x => x.name !== this.settings.access.interface && x.name !== 'loopback').map(x => [x.name, x.name + (x.device ? ' · ' + x.device : '')]);
    if (kind === 'node') sections.push(fold(_('本机名称与启动设置'), [
     f('node', 'hostname', _('节点名称'), 'text'), f('node', 'autostart', _('开机启动 Tailscale'), 'bool')
    ]));
    if (kind === 'uplink') {
     sections.push(section(_('优先上联'), [
      f('uplink', 'enabled', _('启用优先上联'), 'bool', _('关闭后跟随系统路由。不会更改系统 WAN 的 metric。')),
      f('uplink', 'preferred', _('IPv4 接口'), 'select', null, [['', _('不指定')]].concat(ifaces)),
      f('uplink', 'preferred6', _('IPv6 接口'), 'select', _('可单独选择 IPv6 接口。优先 IPv4 可用但 IPv6 不可用时，专用表会阻断 IPv6。'), [['', _('不指定')]].concat(ifaces)),
      f('uplink', 'interval', _('探测间隔（秒）'), 'number'), f('uplink', 'fail_count', _('连续失败次数'), 'number'), f('uplink', 'recover_count', _('连续恢复次数'), 'number'),
      f('uplink', 'probes', _('IPv4 探测地址'), 'list', _('每行一个 IP，任一探测成功即认为该族可用。最多四个。')),
      f('uplink', 'probes6', _('IPv6 探测地址'), 'list'),
      f('uplink', 'restart_on_change', _('出口改变后重连 Tailscale'), 'bool', _('重启 tailscaled 以重建已有连接，会产生短暂重连；节点身份保留。'))
     ]));
     sections.push(E('details', {}, [E('summary', {}, [_('高级路由设置')]), f('uplink', 'table', _('专用路由表'), 'number', _('应用前检查资源冲突；不能使用 DNSRouter 的表 202。'))]));
    }
    if (kind === 'access') sections.push(...permissions.build(this, ifaces));
    if (kind === 'dns') sections.push(section(_('同步设置'), [
     f('dns', 'mode', _('运行方式'), 'select', _('暂停保留规则；关闭会移除插件托管的规则，保留手工配置。'), [['sync', _('自动同步')], ['paused', _('暂停更新，保留规则')], ['off', _('关闭并清理托管规则')]]),
     f('dns', 'instance', _('dnsmasq 实例'), 'select', _('使用其他 DNS 服务或已关闭 DNS 的实例需要单独适配。'), [['', _('请选择')]].concat(this.cfg.dnsmasq.map(x => [x.name, x.name + ' · ' + x.domain + ' · :' + x.port]))),
     f('dns', 'interval', _('兜底检查间隔（秒）'), 'number'), f('dns', 'retry', _('失败重试间隔（秒）'), 'number'),
     E('p', { 'class': 'tsg-help' }, [_('开机与接口变化会触发检查；配置未变化时不写入闪存、不 reload dnsmasq。完整 Tailnet 域名可直接使用，短主机名需要客户端搜索域。')])
    ]));
    if (kind === 'diagnostics') {
     this.diagnosticKind = E('select', { id: 'tsg-check-kind' }, [['route', _('路由查询')], ['dns', _('DNS 查询')], ['netcheck', _('Tailscale netcheck')], ['firewall', _('Tailscale 防火墙规则')]].map(([v, name]) => E('option', { value: v }, [name])));
     this.diagnosticTarget = E('input', { id: 'tsg-check-target', type: 'text', placeholder: _('IP 地址或完整域名'), spellcheck: 'false' });
     this.diagnosticKind.addEventListener('change', () => { this.diagnosticTarget.disabled = ['netcheck', 'firewall'].includes(this.diagnosticKind.value); });
     sections.push(section(_('按需检查'), [
      E('label', { for: 'tsg-check-kind' }, [_('检查类型')]), this.diagnosticKind,
      E('label', { for: 'tsg-check-target' }, [_('目标')]), this.diagnosticTarget,
      E('div', { 'class': 'tsg-toolbar' }, [button(_('运行检查'), () => this.startJob('diagnose', { kind: this.diagnosticKind.value, target: this.diagnosticTarget.value.trim() }), true, !this.writable), button(_('读取服务日志'), async () => { const data = unwrap(await getLogs()); dom.content(this.logBox, E('pre', {}, [data.output || _('尚无服务日志')])); })])
     ]));
     this.logBox = E('div'); sections.push(section(_('日志'), [this.logBox]));
     sections.push(button(_('导出排障信息'), () => {
      const data = { exported_at: new Date().toISOString(), version: '0.5.0-r1', status: this.state, configuration: this.cfg.value };
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = E('a', { href: url, download: 'tailscale-gateway-diagnostics.json' }); document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
     }));
    }
    dom.content(this.form, sections);
   },
   renderRuntime: function() {
    const s = this.state, sections = [], age = Date.now() / 1000 - (s.checked_at || 0), n = s.node || {}, up = s.uplink || {}, dns = s.dns || {};
    if (this.cfg.legacy && !this.cfg.managed) sections.push(notice(_('检测到旧后台服务。首次按现有配置接管，完成后即可调整设置。')));
    if (age > 90) sections.push(notice(_('状态已过期，请检查后台采集服务。'), true));
    if (s.recovery) sections.push(notice(_('上一次应用需要恢复，请到「高级设置」的「诊断与日志」处理。'), true));
    if ((s.drift || []).length) sections.push(notice(_('检测到外部修改：') + s.drift.join(', '), true));
    if (kind === 'overview' || kind === 'node') {
     const peers = s.peers || [], online = peers.filter(p => p.online).length;
     const connected = n.state === 'Running' && n.online;
     const state = n.state === 'Running' ? (connected ? _('已连接') : _('运行中，协调状态离线')) : text(n.state);
     sections.push(E('div', { 'class': 'tsg-status' }, [
      E('div', {}, [
       E('strong', {}, [n.hostname || _('本机')]),
       E('span', { 'class': connected ? 'tsg-online' : 'tsg-offline' }, [state])
      ]),
      E('span', { 'class': 'tsg-help' }, [(s.managed ? _('已接管') : _('观察模式')) + ' · ' + when(s.checked_at)])
     ]));
     if (kind === 'overview') {
      const access = this.cfg.value.access;
      const item = (key, title, detail) => {
       const anchor = link(key, title);
       anchor.appendChild(E('strong', {}, [detail]));
       return anchor;
      };
      sections.push(E('div', { 'class': 'tsg-metrics' }, [
       item('node', _('设备'), online + ' / ' + peers.length + _(' 在线')),
       item('access', _('Tailnet 访问本地'), permissions.overview(this)),
       item('dns', _('DNS 最近成功'), when(dns.last_success))
      ]));
      if ((s.warnings || []).length) sections.push(section(_('需要留意'), s.warnings.map(x => E('p', {}, [x]))));
      sections.push(facts([
       [_('Tailscale IPv4 出口'), up.active === 'system' ? _('系统路由') : text(up.active)],
       [_('Tailscale IPv6 出口'), up.ipv6 === 'blocked' ? _('优先 IPv6 不可用，专用表已阻断') : up.ipv6 === 'system' ? _('系统路由') : text(up.ipv6)],
       [_('本地访问 Tailnet 节点'), access.lan_enabled ? access.sources.join('、') || _('未选择来源') : _('已关闭')],
       [_('本地访问远端子网'), access.remote_enabled ? _('已开启') : _('已关闭')],
       ...((access.site_pairs || []).length ? [[_('Site-to-Site 保留真实 IP'), access.site_pairs.length + _(' 对网段已配置')]] : [])
      ]));
      sections.push(fold(_('当前网络'), [this.interfaceTable()]));
      if (s.memory) sections.push(fold(_('内存保护'), [facts([
       [_('Tailscale 当前占用'), bytes(s.memory.process ? s.memory.process.rss_kib * 1024 : null)],
       [_('系统可用内存'), bytes(s.memory.system.available_kib == null ? null : s.memory.system.available_kib * 1024)],
       [_('保护状态'), s.memory.value.enabled ? (s.memory.service.running ? _('保护运行中') : _('保护未运行')) : _('已关闭')]
      ]), link('memory', _('管理内存保护'))]));
      sections.push(E('div', { 'class': 'tsg-toolbar' }, [link('uplink', _('上联策略')), link('diagnostics', _('诊断与日志'))]));
     } else {
      if ((n.health || []).length) sections.push(section(_('Tailscale 提示'), n.health.map(x => E('p', {}, [x]))));
      const controls = fold(_('本机信息与连接管理'), [
       facts([[_('Tailscale 地址'), E('div', {}, (n.ips || []).map(copyable))], [_('完整 DNS 名'), copyable(n.dns_name)], [_('版本'), n.version]]),
       E('div', { 'class': 'tsg-toolbar' }, [
        button(_('登录'), () => this.confirmNode('login', _('开始浏览器登录流程。')), !connected, !this.writable),
        button(_('连接'), () => this.startJob('node_action', { action: 'connect' }), false, !this.writable),
        button(_('断开'), () => this.confirmNode('disconnect', _('断开后，LAN 到 Tailnet 和本机 Exit Node 将暂时不可用。')), false, !this.writable),
        button(_('启动服务'), () => this.startJob('node_action', { action: 'start' }), false, !this.writable),
        button(_('停止服务'), () => this.confirmNode('stop', _('停止 tailscaled 会中断经本机的 Tailscale 连接。')), false, !this.writable),
        button(_('注销'), () => this.confirmNode('logout', _('注销后需要重新登录，经本机的 Tailnet 访问将中断。')), false, !this.writable)
       ])
      ]);
      controls.open = !connected;
      sections.push(controls);
      const names = { idle: _('空闲'), direct4: _('IPv4 直连'), direct6: _('IPv6 直连'), relay: _('中继'), unknown: _('未知') };
      const directory = aliases.inventory(this);
      this.aliasPanel.update(directory);
      const devices = peers.slice().sort((a, b) => Number(b.online) - Number(a.online)).map(peer => {
       const ip = (peer.ips || [])[0], item = directory.byPeer.get(peer);
       const edit = button(_('别名'), () => aliases.editor(this, item), false, !this.aliasData?.revision);
       edit.setAttribute('aria-label', _('编辑别名') + ' · ' + (item.alias || item.name || text(ip)));
       return E('div', { 'class': 'tsg-peer' }, [
        E('div', {}, [
         E('strong', { dir: 'auto' }, [item.alias || item.name || _('未命名设备')]),
         E('span', { 'class': peer.online ? 'tsg-online' : 'tsg-offline' }, [peer.online ? _('在线') : _('离线')]),
         ...(item.alias && item.name ? [E('div', { 'class': 'tsg-caption' }, [item.name])] : [])
        ]),
        copyable(ip),
        E('div', {}, [names[peer.path] || names.unknown, peer.relay ? ' · ' + peer.relay : '',
         E('div', { 'class': 'tsg-caption' }, [_('接收 ') + bytes(peer.rx) + _(' · 发送 ') + bytes(peer.tx)])]),
        E('div', { 'class': 'tsg-peer-actions' }, [
         ...(this.writable && item.id ? [edit] : []),
         button(_('Ping'), () => this.startJob('diagnose', { kind: 'ping', target: ip }), false, !this.writable || !ip)
        ])
       ]);
      });
      dom.content(this.peerList, section(_('Tailnet 设备') + ' · ' + online + ' / ' + peers.length + _(' 在线'),
       devices.length ? devices : [E('p', {}, [_('尚未发现其他设备。')])]));
     }
    }
    if (kind === 'uplink') {
     sections.push(facts([[_('IPv4 实际出口'), up.active], [_('IPv6 实际出口'), up.ipv6]]));
     if (up.error) sections.push(notice(up.error, true));
     sections.push(fold(_('探测记录与系统上联'), [
      facts([[_('IPv4 连续成功 / 失败'), text(up.successes) + ' / ' + text(up.failures)], [_('IPv6 连续成功 / 失败'), text(up.ipv6_successes) + ' / ' + text(up.ipv6_failures)], [_('最近探测'), when(up.checked_at)]]),
      this.interfaceTable(), E('a', { href: L.url('admin/network/network') }, [_('在网络设置中调整普通上网优先级')])
     ]));
    }
    if (kind === 'access') {
     this.updateEgress?.();
     this.updateSitePairs?.();
     const remote = s.subnets || {}, stale = Date.now() / 1000 - (remote.checked_at || 0) > (remote.poll_seconds || 300) * 2 + 30;
     const names = { ready: _('已放行'), unavailable: _('不可用'), excluded: _('已排除'), disabled: _('未启用') };
     const rows = (remote.rows || []).map(r => {
      let label = names[r.state] || _('待同步'), reason = r.reason;
      if (r.state === 'ready' && (remote.state !== 'ok' || stale || !(remote.applied || []).includes(r.cidr))) {
       label = _('待同步'); reason = _('尚未确认防火墙放行状态');
      }
      return [E('span', { 'class': 'tsg-address' }, [r.cidr]), label, r.peers.join(', '), reason];
     });
     if (remote.enabled && remote.error) sections.push(notice(remote.error, true));
     if (remote.enabled && stale) sections.push(notice(_('子网同步状态已过期，请检查后台服务或立即同步。'), true));
     const report = E('div', {}, [
      E('p', {}, [remote.enabled ? _('自动同步已启用 · 最近检查：') + when(remote.checked_at) : _('自动同步未启用。')]),
      rows.length ? table([_('网段'), _('状态'), _('子网路由器'), _('说明')], rows) : E('p', {}, [_('尚未发现远端 IPv4 子网。请在远端节点发布路由，并在 Tailscale 控制台批准。')]),
      E('p', { 'class': 'tsg-help' }, [_('路由变化时同步，每 300 秒兜底核对；未变化时不重写规则。路由撤回后保留出口保护，防止已识别网段转走其他上联；排除网段或关闭功能会清除对应保护。已放行表示规则就绪，连通性仍受远端服务和 ACL 限制。')]),
      button(_('立即同步子网'), () => this.startJob('subnet_sync', {}), false, !this.writable || !remote.enabled || this.busy)
     ]);
     if (this.remoteStatus) dom.content(this.remoteStatus, report);
     else sections.push(report);
    }
    if (kind === 'dns') {
     const names = { unchanged: _('规则已一致'), updated: _('已更新规则'), error: _('同步失败，保留有效规则'), deferred: _('等待其他配置编辑完成') };
     const modes = { sync: _('自动同步'), paused: _('暂停更新，保留规则'), off: _('已关闭') };
     sections.push(facts([[_('运行方式'), modes[dns.mode] || text(dns.mode)], [_('状态'), names[dns.state] || text(dns.state)], [_('最近成功'), when(dns.last_success)]]));
     if (dns.state === 'error' && dns.reason) sections.push(notice(dns.reason, true));
     const instance = this.cfg.dnsmasq.find(x => x.name === this.cfg.value.dns.instance);
     sections.push(fold(_('同步详情与托管规则'), [
      facts([[_('详情'), dns.reason], [_('最近检查'), when(dns.checked_at)], [_('最近变更'), when(dns.last_change)]]),
      E('p', {}, [_('原有默认上游：') + ((instance && (instance.servers || []).filter(x => !x.startsWith('/')).join(', ')) || _('按现有 dnsmasq 配置'))]),
      table([_('域名及子域名'), _('DNS 上游')], (dns.rules || []).map(rule => { const parts = rule.split('/'); return [parts[1], parts.slice(2).join('/')]; }))
     ]));
     sections.push(E('div', { 'class': 'tsg-toolbar' }, [button(_('立即同步'), () => this.startJob('dns_sync', {}), false, !this.writable || !s.managed || this.cfg.value.dns.mode !== 'sync'), button(_('预览生成规则'), () => this.startJob('dns_sync', { preview: true }), false, !this.writable || !s.managed || this.cfg.value.dns.mode !== 'sync')]));
    }
    if (kind === 'diagnostics') {
     const rows = [];
     Object.entries(s.services || {}).forEach(([name, instances]) => rows.push([name, instances.length ? instances.map(x => x.running ? _('运行中') + ' · PID ' + x.pid : _('未运行')).join(', ') : _('未运行')]));
     sections.push(section(_('服务'), [facts(rows)]));
     if (s.last_apply) sections.push(section(_('最近应用'), [facts([[_('时间'), when(s.last_apply.time)], [_('状态'), s.last_apply.state], [_('详情'), s.last_apply.error || _('应用完成')]]),
      s.last_apply.state === 'applied' ? button(_('撤销这次应用'), () => this.confirmAction(_('撤销最近应用'), _('仅恢复仍与本次结果一致的托管配置；遇到后续修改将停止自动恢复。'), 'rollback', { id: s.last_apply.id }), false, !this.writable) : null]));
     if (s.recovery) sections.push(button(_('恢复未完成的应用'), () => this.startJob('recover', {}), false, !this.writable));
     if (s.managed) sections.push(button(_('预览撤销接管'), async () => {
      try {
       const fresh = unwrap(await config()), input = { revision: fresh.revision }, data = unwrap(await releasePlan(input));
       dom.content(this.preview, section(_('撤销接管预览'), [
        E('p', {}, [_('恢复接管前的托管资源和原生偏好，停止网关扩展服务。存在旧后台服务时恢复其原有状态。')]),
        table([_('资源'), _('当前'), _('恢复为')], data.diffs.map(x => [x.resource, E('pre', {}, [JSON.stringify(x.before, null, 2)]), E('pre', {}, [JSON.stringify(x.after, null, 2)])])),
        button(_('撤销接管'), () => this.startJob('release', input), true, !this.writable)
       ]));
      } catch (e) { dom.content(this.preview, notice(e.message, true)); }
     }, false, !this.writable));
    }
    // Preserve disclosures across background refreshes, including keyboard navigation.
    const previous = this.runtime.querySelectorAll?.('details') || [];
    const expanded = new Map(Array.from(previous, el => [el.firstChild.textContent, el.open]));
    const active = globalThis.document?.activeElement;
    const focus = Array.from(this.runtime.querySelectorAll?.('summary, button, a') || []).indexOf(active);
    dom.content(this.runtime, sections);
    for (const el of this.runtime.querySelectorAll?.('details') || []) {
     const label = el.firstChild.textContent;
     if (expanded.has(label)) el.open = expanded.get(label);
    }
    if (focus >= 0) {
     const next = this.runtime.querySelectorAll('summary, button, a')[focus];
     if (next?.textContent === active.textContent && next.closest('.tsg-peer')?.querySelector('.tsg-address')?.textContent ===
        active.closest('.tsg-peer')?.querySelector('.tsg-address')?.textContent) next.focus({ preventScroll: true });
    }
   },
   interfaceTable: function() {
    return table([_('接口'), _('状态'), _('设备'), _('IPv4'), _('默认路由 metric')], (this.state.interfaces || []).filter(x => x.interface !== 'loopback').map(x => [x.interface, x.up ? _('已连接') : _('未连接'), x.l3_device, (x['ipv4-address'] || []).map(a => a.address + '/' + a.mask).join(', '), x.metric]));
   },
   confirmNode: function(action, message) { return this.confirmAction(_('Tailscale 节点操作'), message, 'node_action', { action }); },
   confirmAction: function(title, message, operation, data) {
    ui.showModal(title, [E('p', {}, [message]), E('div', { 'class': 'tsg-toolbar' }, [button(_('取消'), () => ui.hideModal()), button(_('确认执行'), () => { ui.hideModal(); return this.startJob(operation, data); }, true)])]);
   },
   previewChanges: async function(replaceSnat) {
    if (this.busy || this.configBusy || !this.writable || (kind === 'access' && permissions.validate(this.settings))) return;
    const sequence = ++this.previewSequence, version = this.draftVersion;
    try {
     const input = { revision: this.cfg.revision, value: clone(this.settings), adopt: !this.cfg.managed };
     if (replaceSnat) input.replace_snat = replaceSnat;
     const data = unwrap(await plan(input));
     if (sequence !== this.previewSequence || version !== this.draftVersion) return;
     const egress = kind === 'access' ? permissions.egressPreview(data, input.value) : null;
     const changes = data.diffs.map(x => [x.resource, E('pre', {}, [JSON.stringify(x.before, null, 2)]), E('pre', {}, [JSON.stringify(x.after, null, 2)])]);
     const lines = summary.describe(data, this.cfg.value, input.value);
     const replacements = replaceSnat
      ? [button(_('保留手工 SNAT 并重新预览'), () => this.previewChanges())]
      : (data.snat_candidates || []).map(s => button(_('预览替换手工 SNAT · ') + s.label, () => this.previewChanges(s.id)));
     dom.content(this.preview, section(_('确认变更'), [
      data.adopt ? notice(_('将接管当前配置并交接旧后台服务，保留 Tailscale 身份。')) : null,
      egress,
      lines.length ? E('ul', { 'class': 'tsg-summary' }, lines.map(x => E('li', {}, [x]))) : E('p', {}, [_('现有规则无需改变。')]),
      data.impacts?.length ? E('ul', { 'class': 'tsg-impacts' }, data.impacts.map(x => E('li', {}, [x]))) : null,
      data.warnings?.length ? E('ul', { 'class': 'tsg-warnings', role: 'status' }, data.warnings.map(x => E('li', {}, [x]))) : null,
      changes.length ? fold(_('技术详情') + ' · ' + changes.length, [table([_('资源'), _('现有'), _('应用后')], changes)]) : null,
      ...replacements,
      E('div', { 'class': 'tsg-toolbar' }, [button(_('取消'), () => { this.previewSequence++; dom.content(this.preview, []); }), button(data.adopt ? _('接管并应用') : _('保存并应用'), () => {
       if (sequence !== this.previewSequence) return;
       if (version !== this.draftVersion || input.revision !== this.cfg.revision) {
        dom.content(this.preview, notice(_('设置已变化，请重新预览。'), true)); return;
       }
       const auto = input.value.access?.inbound_rules?.some(r => r.via === ':auto');
       if (data.site_token) input.site_token = data.site_token;
       return this.startJob('apply', auto && data.egress_token ? { ...input, egress_token: data.egress_token } : input);
      }, true, !this.writable || !(data.adopt || changes.length || this.cfg.legacy_inbound))])
     ]));
     this.preview.scrollIntoView({ block: 'nearest' });
    } catch (e) {
     if (sequence !== this.previewSequence || version !== this.draftVersion) return;
     const match = /^反向规则 (\d+)[：（]/.exec(e.message);
     if (match && this.showInboundError) this.showInboundError(Number(match[1]) - 1);
     else if (/Site-to-Site/i.test(e.message)) this.showSiteError?.();
     dom.content(this.preview, notice(e.message, true));
     this.preview.scrollIntoView({ block: 'nearest' });
    }
   },
   startJob: async function(operation, data) {
    if (this.busy || !this.writable) return;
    this.busy = true;
    this.updateActions();
    if (configActions.includes(operation)) this.setConfigBusy(true);
    try {
     const job = unwrap(await writes[operation](data));
     sessionStorage.setItem('tsg-job', job.id);
     await this.watchJob(job.id);
    } catch (e) { this.busy = false; this.setConfigBusy(false); dom.content(this.jobOutput, notice(e.message, true)); }
   },
   watchJob: async function(id) {
    this.busy = true;
    this.setConfigBusy(true);
    dom.content(this.jobOutput, notice(_('后台操作进行中，请勿重复提交。操作记录：') + id));
    const started = Date.now();
    try {
     let result;
     for (;;) {
      result = unwrap(await jobStatus(id));
      this.setConfigBusy(configActions.includes(result.action));
      if (['done', 'failed'].includes(result.state)) break;
      if (Date.now() - started > 240000) throw new Error(_('等待超时；操作可能仍在执行，请刷新诊断页面，勿重复提交。'));
      await new Promise(resolve => setTimeout(resolve, 1500));
     }
     sessionStorage.removeItem('tsg-job');
     if (result.state === 'failed') throw new Error(result.error || _('后台操作失败'));
     if (configActions.includes(result.action)) await this.reloadConfig(true, true);
     else if (result.action === 'node_action' && !this.dirty) await this.reloadConfig();
     await this.refresh();
     const data = result.result || {}, content = [notice(_('操作已完成'))];
     if (data.output) content.push(E('pre', {}, [data.output]));
     if (data.auth_url && /^https:\/\/[a-zA-Z0-9.-]+\/a\//.test(data.auth_url)) content.push(E('a', { href: data.auth_url, target: '_blank', rel: 'noopener noreferrer' }, [_('打开 Tailscale 登录页面')]));
     if (data.scope === 'router') content.push(E('p', {}, [_('路由器侧检查退出码：') + data.exit_code]));
     if (data.applied) content.push(E('p', {}, [data.released ? _('已恢复接管前的配置。') : data.adopted ? _('当前配置已接管，后台服务已完成交接。') : _('设置已应用并完成校验。')]));
     if (result.action === 'dns_sync' && data.state) content.push(E('p', {}, [_('DNS 最近成功：') + when(data.state.last_success)]));
     dom.content(this.jobOutput, content);
    } catch (e) { dom.content(this.jobOutput, notice(e.message, true)); }
    finally { this.busy = false; this.setConfigBusy(false); }
   }
  };
 }
});
