import * as fs from 'fs';
import { ROOT, STATE, config_cursor, save_json, read_json, equal, section, uuid } from '../root/usr/share/tailscale-gateway/common.uc';
import { configuration, collect } from '../root/usr/share/tailscale-gateway/state.uc';
import { make_plan } from '../root/usr/share/tailscale-gateway/planner.uc';
import { apply_config, rollback } from '../root/usr/share/tailscale-gateway/apply.uc';

if (!ROOT) die('Isolated fixture required');
let count = 0;
function check(ok, label) { if (!ok) die('FAIL ' + label); count++; print('PASS ' + label + '\n'); }
function rejects(fn, label) { let bad = false; try { fn(); } catch (e) { bad = true; } check(bad, label); }
function request() { let cfg = configuration(); return { revision: cfg.revision, value: cfg.value, adopt: !cfg.managed }; }
function apply(input) { let key = uuid(); apply_config(input, key); return read_json(STATE + '/transactions/' + key + '.json'); }
function grants(req) {
 return map(filter(make_plan(req).resources, (r) => r.applied?.options?.name == 'Allow-Tailscale-to-Subnet'), (r) => r.applied.options);
}
collect();
let input = request(), a = input.value.access;
check(!a.subnet_access && !length(a.inbound_rules), 'fresh install has no inbound grants');
input.value.node.advertise_routes = ['192.0.2.0/24', '2001:db8:41::/64'];
a.lan_enabled = true; a.sources = ['office'];
check(!length(grants(input)), 'publishing prefixes and enabling LAN does not authorize inbound');
a.subnet_access = true;
rejects(() => make_plan(input), 'empty enabled inbound policy is rejected');
let peer = { source: '100.96.0.7', via: 'lab', target: '192.0.2.10' };
for (let bad in [
 {source:''}, {source:'192.0.2.10'}, {source:'100.0.0.0/8'}, {source:'100.96.0.7/10'},
 {source:'fd7a:115c:a1e0::7'}, {source:'* extra'}, {via:'loopback'}, {via:'tailscale'},
 {via:'@tailscale'}, {via:'@missing'}, {via:'unknown'}, {via:'lab*'}, {target:''},
 {target:'192.0.2.0/23'}, {target:'192.0.2.7/24'}, {target:'192.0.3.7'}, {target:'0.0.0.0/0'}, {extra:true}
]) {
 a.inbound_rules = [{...peer, ...bad}];
 rejects(() => make_plan(input), 'reject invalid rule ' + sprintf('%J', bad));
}
a.inbound_rules = [peer, { source:'fd7a:115c:a1e0::8/128', via:'lab', target:'2001:db8:41::/80' }];
let before = grants(input);
check(length(before) == 2 && before[0].src_ip == '100.96.0.7/32' && before[0].dest_ip == '192.0.2.10/32' &&
 before[0].device == 'br-lab' && before[0].direction == 'out' && before[0].dest == 'inside', 'host pair scoped to one interface in shared zone');
check(before[1].family == 'ipv6' && before[1].dest_ip == '2001:db8:41::/80', 'IPv6 rule retains its own peer and prefix');
a.sources = ['office','lab']; push(input.value.node.advertise_routes, '172.16.9.0/24');
check(equal(before, grants(input)), 'adding a LAN source and a published route never adds grants');
a.lan_enabled = false; a.sources = [];
check(equal(before, grants(input)), 'inbound-only works without any local sources');
apply(input);
input = request();
check(equal(input.value.access.sources, []) && equal(before, grants(input)), 'inbound-only UCI round-trip retains both rules');
check(!length(make_plan(input).diffs), 'second inbound preview is idempotent');
input.value.access.lan_enabled = true; input.value.access.sources = ['office'];
input.value.access.remote_enabled = true; input.value.node.accept_routes = true;
apply(input);
input = request();
let forward = section('firewall','tsg_lan_0'), nat = section('firewall','tsg_nat_0'), remote = section('firewall','tsg_remote_lan_0');
input.value.access.subnet_access = false;
let tx = apply(input);
check(!length(grants(request())) && length(configuration().value.access.inbound_rules) == 2, 'turning off inbound removes grants but retains choices');
check(equal(forward,section('firewall','tsg_lan_0')) && equal(nat,section('firewall','tsg_nat_0')) &&
 equal(remote,section('firewall','tsg_remote_lan_0')), 'outbound, SNAT and remote subnet forwarding remain unchanged');
check(!length(rollback(tx,false).problems) && equal(before,grants(request())), 'rollback restores independent grants');

// Simulate the old zone-wide resource and a user-owned exception. The source
// list intentionally differs from the installed destination zone.
input = request();
input.value.access.inbound_rules = [{ source:'*', via:'@wan', target:'192.0.2.0/24' }];
apply(input);
let manifest = read_json(STATE + '/owned.json'), c = config_cursor();
let old = filter(manifest.resources, (r) => r.key == 'tsg_inbound_0')[0];
c.delete('firewall',old.name);
old.key = old.name = old.applied.name = 'tsg_subnet_0_0';
c.set('firewall',old.name,'rule');
for (let k, v in old.applied.options) c.set('firewall',old.name,k,v);
c.set('firewall','manual_exception','rule'); c.set('firewall','manual_exception','name','external grant');
c.set('firewall','manual_exception','src','tailscale'); c.set('firewall','manual_exception','dest','inside'); c.commit('firewall');
c.set('tailscale_gateway','main','schema','1'); c.delete('tailscale_gateway','access','inbound_rules'); c.commit('tailscale_gateway');
save_json(STATE + '/owned.json',manifest);
input = request();
check(configuration().legacy_inbound && equal(input.value.access.inbound_rules,[{source:'*',via:'@wan',target:'192.0.2.0/24'}]), 'migration reads actual old grants only');
check(!length(make_plan(input).diffs), 'unchanged legacy policy requires no firewall rewrite');
check(index(join(' ',make_plan(input).warnings), 'external grant') >= 0, 'preview flags external forwarding rules without taking ownership');
input.value.access.sources = ['office','lab'];
check(equal(grants(input),[old.applied.options]), 'changing LAN in the first upgrade request cannot expand old grants');
tx = apply(input);
check(!configuration().legacy_inbound && equal(grants(request()),[old.applied.options]), 'legacy grants frozen on first save');
check(!length(rollback(tx,false).problems) && configuration().legacy_inbound, 'upgrade rollback recovers schema 1');
input = request(); input.value.access.subnet_access = false; input.value.access.inbound_rules = [];
apply(input);
input = request();
check(!length(input.value.access.inbound_rules) && !section('firewall',old.name), 'empty rules do not fall back to outbound selection');
check(section('firewall','manual_exception').options.name == 'external grant', 'external access exceptions remain untouched');
input.value.access.inbound_rules = [{source:'100.96.0.7',via:'removed',target:'192.0.2.10'}];
check(!length(grants(input)), 'a removed interface cannot block revoking inbound access');
input.value.access.subnet_access = true;
rejects(() => make_plan(input), 'a disabled rule needs a valid interface before enabling it');
input.value.access.subnet_access = false;
delete input.value.access.inbound_rules;
rejects(() => make_plan(input), 'reject stale clients missing inbound settings');
print(sprintf('RESULT %d direction assertions passed\n',count));
