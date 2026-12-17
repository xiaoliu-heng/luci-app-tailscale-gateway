#!/usr/bin/env python3
"""Render isolated UCI through the device's fw4; nft -c never installs rules.
Run tests/run.py first to prepare the private /tmp/tsg-dev fixture.
"""
from pathlib import Path
import subprocess, sys
host = sys.argv[1] if len(sys.argv) > 1 else 'openwrt'
prepare = r'''
import { configuration, collect } from '/tmp/tsg-dev/root/usr/share/tailscale-gateway/state.uc';
import { apply_config } from '/tmp/tsg-dev/root/usr/share/tailscale-gateway/apply.uc';
import { make_plan } from '/tmp/tsg-dev/root/usr/share/tailscale-gateway/planner.uc';
import { config_cursor } from '/tmp/tsg-dev/root/usr/share/tailscale-gateway/common.uc';
let c = config_cursor(); c.delete('firewall', 'tsg_zone', 'device'); c.commit('firewall');
collect(); let cfg = configuration();
cfg.value.node.accept_routes = true; cfg.value.access.remote_enabled = true; cfg.value.access.sources = ['office'];
cfg.value.node.advertise_routes = ['192.0.2.0/24', '2001:db8:41::/64', '172.16.9.0/24'];
cfg.value.access.site_pairs = ['172.16.9.0/24 203.0.113.0/24'];
cfg.value.node.advertise_exit = true;
cfg.value.access.lan_enabled = true;
cfg.value.access.subnet_access = true;
cfg.value.access.inbound_rules = [
 { source: '100.96.0.7', via: 'lab', target: '192.0.2.10', snat: true },
 { source: 'fd7a:115c:a1e0::7', via: 'lab', target: '2001:db8:41::10', snat: true },
 { source: '100.96.0.8', via: '@wan', target: '192.0.2.11' }
];
let request = { revision: cfg.revision, value: cfg.value, adopt: true };
request.site_token = make_plan(request).site_token;
apply_config(request, 'cccccccccccccccccccccccc');
c = config_cursor();
c.set('firewall', 'inside', 'device', ['br-fixture', 'br-lab']);
c.set('firewall', 'outside', 'device', ['fixture-uplink']);
c.set('firewall', 'tsg_zone', 'device', ['tailscale0']); c.commit('firewall');
'''
r = subprocess.run(['ssh', host, 'TSG_ROOT=/tmp/tsg-dev/fixture ucode -'], input=prepare, text=True, capture_output=True)
if r.returncode: sys.exit(r.stderr or r.stdout)
# Only the isolated copy's UCI cursor/state path change. Parser and templates
# are the installed implementation, with no replacement of policy commands.
module = subprocess.check_output(['ssh', host, 'cat /usr/share/ucode/fw4.uc'], text=True)
assert 'this.cursor = uci.cursor();' in module
module = module.replace('this.cursor = uci.cursor();', 'this.cursor = uci.cursor("/tmp/tsg-dev/fixture/etc/config", "/tmp/tsg-dev/fixture/tmp/tsg-read");')
module = module.replace('"/var/run/fw4.state"', '"/tmp/tsg-dev/render/fw4.state"')
subprocess.run(['ssh', host, 'mkdir -p /tmp/tsg-dev/render && cat > /tmp/tsg-dev/render/fw4.uc'], input=module, text=True, check=True)
main = '{% let fw4 = require("fw4"); fw4.load(false); include("/usr/share/firewall4/templates/ruleset.uc", { fw4, type, exists, length, include }); %}'
subprocess.run(['ssh', host, 'cat > /tmp/tsg-dev/render/main.uc'], input=main, text=True, check=True)
r = subprocess.run(['ssh', host, 'utpl -S -L /tmp/tsg-dev/render /tmp/tsg-dev/render/main.uc'], capture_output=True, text=True)
if r.returncode: sys.exit(r.stderr)
assert 'tsg_remote' not in '\n'.join(line for line in r.stderr.splitlines() if 'ignoring' in line or 'unsupported' in line), r.stderr
assert 'ip saddr 172.16.9.0/24 ip daddr @tsg_remote_active' in r.stdout, r.stdout
assert 'include "/tmp/tsg-dev/fixture/etc/tailscale-gateway/subnet-guard.nft"' in r.stdout
assert 'set tsg_remote_sources' in r.stdout and 'set tsg_remote_known' in r.stdout
guard = subprocess.check_output(['ssh', host, 'cat /tmp/tsg-dev/fixture/etc/tailscale-gateway/subnet-guard.nft'], text=True)
assert 'ip saddr 172.16.9.0/24 ip daddr 203.0.113.0/24 ip saddr @tsg_remote_sources ip daddr @tsg_remote_active counter return' in guard
assert 'tcp option maxseg size set rt mtu' in guard and guard.index('counter return') < guard.index('counter masquerade')
def chain(name):
    return r.stdout.split('chain ' + name + ' {', 1)[1].split('\n\t}', 1)[0]
forward = chain('forward_tailscale')
grants = [line for line in forward.splitlines() if 'Allow-Tailscale-to-Subnet' in line]
assert len(grants) == 3, forward
assert all(part in grants[0] for part in ('oifname "br-lab"', 'ip saddr 100.96.0.7', 'ip daddr 192.0.2.10', 'accept_to_inside')), forward
assert all(part in grants[1] for part in ('oifname "br-lab"', 'ip6 saddr fd7a:115c:a1e0::7', 'ip6 daddr 2001:db8:41::10')), forward
assert 'br-fixture' not in forward and 'ip saddr 100.96.0.8' in grants[2] and 'accept_to_wan' in grants[2], forward
assert 'ip daddr 192.0.2.0/24 counter jump reject_to_wan' in forward, forward
assert forward.index(grants[2]) < forward.index('Restrict-Exit-to-Published-Subnet') < forward.index('Accept tailscale to wan forwarding'), forward
assert 'ip saddr 172.16.9.0/24 ip daddr 100.64.0.0/10' in chain('forward_inside')
assert '192.0.2.0/24' not in chain('srcnat_tailscale')
snats = [line for line in r.stdout.splitlines() if 'Tailscale-to-Subnet-SNAT' in line]
assert len(snats) == 2 and all(line in chain('srcnat_inside') for line in snats), snats
assert 'oifname "br-lab" ip saddr 100.96.0.7 ip daddr 192.0.2.10 counter masquerade' in snats[0], snats
assert 'oifname "br-lab" ip6 saddr fd7a:115c:a1e0::7 ip6 daddr 2001:db8:41::10 counter masquerade' in snats[1], snats
r = subprocess.run(['ssh', host, 'nft -c -f -'], input=r.stdout, text=True, capture_output=True)
if r.returncode: sys.exit(r.stderr)
print('PASS installed fw4 renders scoped forwarding, all sets and guard/SNAT include; kernel nft syntax check passed without activation')
