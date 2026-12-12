'use strict';
'require view';
'require ui';
'require poll';
'require dom';
'require tailscale-gateway.v0_4_0_r1.ui as gateway';
'require tailscale-gateway.v0_4_0_r1.memory as memory';

const tabs = { dns: _('DNS'), uplink: _('上联策略'), memory: _('内存保护'), diagnostics: _('诊断与日志') };
function selectedTab() {
 const key = window.location.hash.slice(1);
 return Object.keys(tabs).includes(key) ? key : 'dns';
}
function setHash(key) {
 if (window.location.hash !== '#' + key)
  window.history.replaceState(window.history.state, '', '#' + key);
}
async function loadPanel(key) {
 const page = key === 'memory' ? memory.page() : gateway.page(key);
 page.embedded = true;
 try { return { key, page, data: await page.load() }; }
 catch (error) { return { key, error }; }
}
function revision(page) {
 return page && (page.draftVersion ?? page.editVersion);
}

return view.extend({
 handleSaveApply: null, handleSave: null, handleReset: null,
 load: () => loadPanel(selectedTab()),
 render: function(initial) {
  this.sequence = 0;
  this.buttons = {};
  this.content = E('div', { id: 'tsg-panel' });
  this.feedback = E('div', { role: 'status' });
  const nav = E('div', { 'class': 'tsg-tabs', role: 'group', 'aria-label': _('高级设置') }, Object.keys(tabs).map(key => {
   this.buttons[key] = E('button', {
    type: 'button', 'data-tab': key, 'aria-controls': 'tsg-panel',
    click: () => this.selectTab(key)
   }, [tabs[key]]);
   return this.buttons[key];
  }));
  this.current = initial.key;
  this.mount(initial);
  // One timer for the whole view. Hidden tabs neither fetch nor resume jobs.
  poll.add(() => this.active ? this.active.refresh() : Promise.resolve(), 15);
  window.addEventListener('hashchange', () => this.selectTab(selectedTab()));
  window.addEventListener('beforeunload', event => {
   if (this.active?.dirty) { event.preventDefault(); event.returnValue = ''; }
  });
  return E('div', { 'class': 'tsg-app tsg-advanced' }, [
   E('link', { rel: 'stylesheet', href: L.resource('tailscale-gateway/style.css') + '?v=0.4.0-r1' }),
   E('h2', {}, [E('span', { 'class': 'tsg-brand' }, [_('Tailscale 网关')]), _('高级设置')]), nav, this.feedback, this.content
  ]);
 },
 mount: function(result) {
  const { key, page, data, error } = result;
  if (error) {
   dom.content(this.feedback, E('p', { 'class': 'alert-message error', role: 'alert' }, [
    _('无法加载') + tabs[key] + ' · ' + error.message,
    E('button', { type: 'button', 'class': 'cbi-button', click: () => this.selectTab(key) }, [_('重试')])
   ]));
  } else {
   dom.content(this.content, page.render(data));
   this.current = key; this.active = page;
   dom.content(this.feedback, []);
  }
  for (const [name, button] of Object.entries(this.buttons))
   button.setAttribute('aria-pressed', String(this.current === name));
  setHash(this.current);
 },
 selectTab: function(key) {
  const sequence = ++this.sequence, previous = this.active, draft = revision(previous);
  setHash(this.current);
  dom.content(this.feedback, []);
  if (previous && key === this.current) return;
  const changed = () => {
   if (sequence !== this.sequence) return true;
   if (previous && (previous.busy || previous.configBusy || revision(previous) !== draft)) {
    dom.content(this.feedback, E('p', { 'class': 'alert-message notice' }, [
     previous.busy || previous.configBusy ? _('操作进行中，请完成后再切换。') : _('设置已变化，已保留当前页面。')
    ]));
    return true;
   }
   return false;
  };
  const open = async () => {
   if (changed()) return;
   dom.content(this.feedback, E('p', { 'class': 'tsg-help' }, [_('正在加载') + tabs[key] + '…']));
   const result = await loadPanel(key);
   if (!changed()) this.mount(result);
  };
  if (changed()) return;
  if (!previous || !previous.dirty) return open();
  ui.showModal(_('放弃未应用的修改？'), [
   E('p', {}, [_('切换到') + tabs[key] + _('将放弃当前标签中的草稿。')]),
   E('div', { 'class': 'tsg-toolbar' }, [
    E('button', { type: 'button', 'class': 'cbi-button', click: () => ui.hideModal() }, [_('继续编辑')]),
    E('button', { type: 'button', 'class': 'cbi-button cbi-button-negative', click: () => { ui.hideModal(); return open(); } }, [_('放弃并切换')])
   ])
  ]);
 }
});
