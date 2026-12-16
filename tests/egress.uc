import * as fs from 'fs';
import { ROOT, STATE, equal, save_json, section, uuid } from '../root/usr/share/tailscale-gateway/common.uc';
import { collect, configuration } from '../root/usr/share/tailscale-gateway/state.uc';
import { make_plan } from '../root/usr/share/tailscale-gateway/planner.uc';
import { apply_config } from '../root/usr/share/tailscale-gateway/apply.uc';

if (!ROOT) die('Isolated fixture required');
let count = 0;
function check(ok, label) { if (!ok) die('FAIL ' + label); count++; print('PASS ' + label + '\n'); }
function rejects(fn, label) { let bad = false; try { fn(); } catch (e) { bad = true; } check(bad, label); }
function request() {
 let cfg = configuration();
 return { revision:cfg.revision, value:cfg.value, adopt:!cfg.managed };
}
const prefix = '192.0.2.0/24', peer = '100.96.0.7', target = '192.0.2.10';
function draft(overrides) {
 let req = request();
 req.value.node.advertise_routes = [prefix];
 req.value.access.subnet_access = true;
 req.value.access.inbound_rules = [{ source:peer, via:':auto', target, snat:true, ...overrides }];
 return req;
}
function fib(device, routes) {
 save_json(ROOT + '/egress-get-4.json', device ? [{ dst:target, dev:device }] : []);
 save_json(ROOT + '/egress-main-4.json', routes ?? [{ dst:prefix, dev:device }]);
}
// lab and office share a zone, while lte belongs to the separate wan zone.
save_json(ROOT + '/interfaces.json', { interface:[
 { interface:'lab', up:true, l3_device:'br-lab', 'ipv4-address':[{address:'192.0.2.1',mask:24}] },
 { interface:'office', up:true, l3_device:'br-office', 'ipv4-address':[{address:'172.16.9.1',mask:24}] },
 { interface:'lte', up:true, l3_device:'eth8' }
] });
fib('br-lab');
collect();
let published = request();
published.value.node.advertise_routes = [prefix];
check(!length(filter(make_plan(published).resources, (r) => r.applied?.options?.name == 'Allow-Tailscale-to-Subnet')),
 'publishing a detected route does not grant inbound access');
let wide = make_plan(draft({source:'*',target:prefix,snat:false}));
check(equal(wide.config.access.inbound_rules,[{source:'*',target:prefix,snat:false,via:'lab'}]) &&
 wide.inbound.routes[0].device == 'br-lab', 'wildcard subnet grant binds only to the detected interface');
let log = fs.readfile(ROOT + '/commands.log');
check(index(log, 'route get 192.0.2.2 from 100.64.0.1 iif tailscale0') >= 0 &&
 index(log, 'route get 192.0.2.254 from 100.127.255.254 iif tailscale0') >= 0 &&
 index(log, 'route get 192.0.2.1 from ') < 0, 'subnet lookup checks both ends and skips the local gateway address');
rejects(() => make_plan(draft({target:'192.0.2.1'})), 'a router input address is not a forwarded host');
let plan = make_plan(draft({}));
check(plan.inbound.rules[0].state == 'match' && plan.config.access.inbound_rules[0].via == 'lab' &&
 type(plan.egress_token) == 'string' && length(plan.egress_token), 'automatic preview resolves a concrete interface and supplies a token');
check(index(fs.readfile(ROOT + '/commands.log'), '/sbin/ip -4 -j route get ' + target + ' from ' + peer + ' iif tailscale0') >= 0,
 'lookup models forwarded traffic from the selected peer on the TUN');
check(make_plan(draft({via:'lab'})).inbound.rules[0].state == 'match', 'explicit matching interface is valid');
check(make_plan(draft({via:'@inside'})).inbound.rules[0].state == 'match', 'explicit matching zone is valid');
rejects(() => make_plan(draft({via:'office'})), 'wrong interface in the same zone is rejected');
rejects(() => make_plan(draft({via:'lte'})), 'wrong interface in another zone is rejected');
rejects(() => make_plan(draft({via:'@wan'})), 'wrong manual zone is rejected');

save_json(ROOT + '/egress-main-6.json', [{dst:'2001:db8:41::/64', dev:'eth8'}]);
save_json(ROOT + '/egress-get-6.json', [{dst:'2001:db8:41::10', dev:'eth8'}]);
let v6 = draft({source:'fd7a:115c:a1e0::7', target:'2001:db8:41::10', snat:false});
v6.value.node.advertise_routes = ['2001:db8:41::/64'];
collect();
let v6plan = make_plan(v6);
check(v6plan.config.access.inbound_rules[0].via == 'lte' && v6plan.inbound.rules[0].state == 'match' &&
 !v6plan.config.access.inbound_rules[0].snat, 'IPv6 uses its own routing table and preserves SNAT off');

fib(null, []);
collect();
check(make_plan(draft({via:'lab'})).inbound.rules[0].state == 'unknown', 'an unverified manual choice is not reported as matched');
rejects(() => make_plan(draft({})), 'unresolved route cannot become an automatic grant');
fib('eth8', [{dst:prefix, dev:'br-lab'}]);
collect();
rejects(() => make_plan(draft({})), 'forwarded lookup must agree with the main table');
fib('br-lab', [{dst:prefix, dev:'br-lab'}, {dst:'192.0.2.128/25', dev:'eth8'}]);
collect();
check(make_plan(draft({target:prefix, via:'lab'})).inbound.rules[0].state == 'ambiguous', 'manual prefix grant reports mixed egress');
rejects(() => make_plan(draft({target:prefix})), 'a more specific route through another device prevents prefix-wide auto selection');
check(make_plan(draft({})).config.access.inbound_rules[0].via == 'lab', 'a host outside the conflicting subroute remains unambiguous');

fib('br-lab');
collect();
let prior = request().revision;
plan = make_plan(draft({}));
rejects(() => apply_config(draft({}), uuid()), 'automatic apply requires the reviewed token');
rejects(() => apply_config({...draft({source:'*'}),egress_token:plan.egress_token},uuid()), 'a reviewed single-peer token cannot authorize a wildcard');
let reviewed = {...draft({}), egress_token:plan.egress_token};
fib('eth8');
rejects(() => apply_config(reviewed, uuid()), 'route change after preview rejects the old token even before another collector run');
check(request().revision == prior && !fs.access(STATE + '/pending.json') && !section('firewall','tsg_inbound_0'),
 'failed token checks leave policy and ownership untouched');
collect();
let fresh = make_plan(draft({}));
check(fresh.egress_token != plan.egress_token && fresh.config.access.inbound_rules[0].via == 'lte',
 'a fresh preview shows the new interface and token');
apply_config({...draft({}), egress_token:fresh.egress_token}, uuid());
let saved = request().value.access.inbound_rules[0];
check(equal(saved,{source:peer + '/32', via:'lte', target:target + '/32', snat:true}) &&
 index(fs.readfile(ROOT + '/etc/config/tailscale_gateway'), ':auto') < 0, 'UCI stores a pinned interface and the original peer, target and SNAT flag');
check(section('firewall','tsg_inbound_0').options.dest == 'wan' &&
 section('firewall','tsg_inbound_nat_0').options.device == 'eth8', 'forwarding and paired SNAT use the resolved WAN exit');
check(collect().inbound.routes[0].state == 'detected', 'collector reports the published subnet independently of its grant');
let matched = make_plan(request());
fib('br-lab');
collect();
let legacy = make_plan(request());
check(legacy.inbound.rules[0].state == 'mismatch' && length(legacy.warnings) > length(matched.warnings) &&
 !length(legacy.diffs) && equal(legacy.config.access.inbound_rules[0], saved), 'unchanged historical mismatch warns without silently migrating');
let duplicate = request();
push(duplicate.value.access.inbound_rules, {...saved});
rejects(() => make_plan(duplicate), 'a historical mismatch does not exempt a newly added duplicate');
let revoke = request();
revoke.value.access.subnet_access = false;
check(make_plan(revoke).inbound.rules[0].state == 'disabled', 'a stale exit does not block revoking the policy');
let fix = request();
fix.value.access.inbound_rules[0].via = ':auto';
let correction = make_plan(fix);
check(equal(correction.config.access.inbound_rules[0], {...saved, via:'lab'}), 'correcting the exit changes only the interface');
apply_config({...fix, egress_token:correction.egress_token}, uuid());
check(section('firewall','tsg_inbound_0').options.device == 'br-lab' &&
 section('firewall','tsg_inbound_nat_0').options.device == 'br-lab' && !length(make_plan(request()).diffs),
 'correction updates both devices and the next preview is idempotent');
print(sprintf('RESULT %d egress assertions passed\n',count));
