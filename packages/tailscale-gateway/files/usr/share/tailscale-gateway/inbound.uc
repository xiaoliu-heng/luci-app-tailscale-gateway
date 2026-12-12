import { STATE, array, cidr, id, overlaps, read_json, section, sections } from './common.uc';

// Schema 1 combined every selected source zone with every published route.
// Freeze the grants actually owned by the plugin, never the new draft's
// outbound interfaces or the current (possibly externally changed) routes.
export function legacy_inbound() {
	let rules = [];
	for (let r in read_json(STATE + '/owned.json', {})?.resources || []) {
		let o = r.applied?.options;
		if (r.package != 'firewall' || !match(r.key, /^tsg_subnet_[0-9]+_[0-9]+$/) ||
		    r.applied?.type != 'rule' || o?.target != 'ACCEPT') continue;
		push(rules, { source: o.src_ip || '*', via: '@' + o.dest, target: o.dest_ip });
	}
	return rules;
};

export function parse_inbound(lines) {
	return map(lines, (line) => {
		let parts = split(trim(line), /[ \t]+/);
		if (length(parts) != 3) die('反向规则需包含来源、出口和目标。');
		return { source: parts[0], via: parts[1], target: parts[2] };
	});
};

function network(value) {
	let address = split(value, '/')[0], bytes = iptoarr(address);
	if (!bytes) die('无效 IP 地址');
	let net = cidr(index(value, '/') < 0 ? value + '/' + (8 * length(bytes)) : value);
	if (split(net, '/')[0] != arrtoip(bytes)) die('请输入网段的起始地址，或直接填写单个 IP');
	return net;
}

function within(child, parent) {
	return overlaps(child, parent) && int(split(child, '/')[1]) >= int(split(parent, '/')[1]);
}

// A grant is one tuple, not three independent lists that form a cross-product.
// '@zone' retains legacy zone-wide egress. Interface grants also match oifname.
export function validate_inbound(rows, access, advertised, zones) {
	if (type(rows) != 'array') die('缺少反向访问规则，请重新加载页面。');
	if (length(rows) > 1024) die('反向访问规则过多。');
	if (access.subnet_access && !length(rows)) die('启用 Tailnet → 本地网络时，请至少添加一条允许规则。');
	let out = [];
	for (let i, row in rows) {
		try {
			if (type(row) != 'object' || length(keys(row)) != 3) die('规则格式无效');
			for (let k in ['source', 'via', 'target'])
				if (type(row[k]) != 'string' || !length(row[k]) || length(row[k]) > 80 || match(row[k], /[[:space:]]/))
					die('请完整填写来源、出口和目标');
			let target = network(row.target), via = row.via, source = row.source;
			if (source != '*') {
				source = network(source);
				let pool = index(target, ':') >= 0 ? 'fd7a:115c:a1e0::/48' : '100.64.0.0/10';
				if (!within(source, pool)) die('来源须为与目标同地址族的 Tailnet IP 或网段');
			}
			if (substr(via, 0, 1) == '@') {
				let zone = id(substr(via, 1));
				if (zone == access.zone || (access.subnet_access && index(zones, zone) < 0)) die('无效的目标防火墙区域');
			} else if (id(via) == 'loopback' || via == access.interface || (access.subnet_access && section('network', via)?.type != 'interface')) {
				die('无效的本地出口接口');
			}
			if (access.subnet_access && !length(filter(advertised, (p) => within(target, p))))
				die('目标必须位于本机发布的子网内');
			push(out, { source, via, target });
		} catch (e) {
			die('反向规则 ' + (i + 1) + '：' + (e.message || '' + e));
		}
	}
	return out;
};

export function inbound_resources(cfg, manifest, snapshot, add) {
	let a = cfg.access, n = cfg.node;
	// Retain the original resource IDs on upgrade, including ownership history.
	let slots = filter(manifest.resources || [], (r) => match(r.key, /^tsg_subnet_[0-9]+_[0-9]+$/));
	let zones = sections('firewall', 'zone'), permitted = {};
	if (a.subnet_access) for (let i, row in a.inbound_rules) {
		let family = index(row.target, ':') >= 0 ? 'ipv6' : 'ipv4';
		let rule = { name: 'Allow-Tailscale-to-Subnet', src: a.zone, dest_ip: row.target, family, proto: 'all', target: 'ACCEPT' };
		if (row.source != '*') rule.src_ip = row.source;
		if (substr(row.via, 0, 1) == '@') {
			rule.dest = substr(row.via, 1);
			if (row.source == '*') permitted[rule.dest + '/' + row.target] = true;
		} else {
			let found = filter(zones, (z) => index(array(z.options.network), row.via) >= 0);
			if (length(found) != 1 || found[0].options.name == a.zone) die('出口接口必须属于一个本地防火墙区域：' + row.via);
			rule.dest = found[0].options.name;
			let net = filter(snapshot?.interfaces || [], (x) => x.interface == row.via)[0];
			let dev = net?.l3_device || net?.device || section('network', row.via)?.options.device;
			if (type(dev) != 'string' || !match(dev, /^[a-zA-Z0-9_.-]{1,15}$/) || dev == 'lo' || dev == a.device)
				die('无法确定反向访问的出口设备，请检查接口：' + row.via);
			rule.device = dev;
			rule.direction = 'out';
		}
		add('firewall', 'rule', slots[i]?.key || ('tsg_inbound_' + i), rule);
	}
	// fw4 runs zone rules before broad forwarding. Do not let an Exit Node
	// grant implicitly permit access to a published subnet on that zone.
	if (n.advertise_exit) for (let i, zone in a.internet_zones) for (let j, route in n.advertise_routes) {
		if (permitted[zone + '/' + route]) continue;
		add('firewall', 'rule', 'tsg_exit_guard_' + i + '_' + j, {
			name: 'Restrict-Exit-to-Published-Subnet', src: a.zone, dest: zone, dest_ip: route,
			family: index(route, ':') >= 0 ? 'ipv6' : 'ipv4', proto: 'all', target: 'REJECT'
		});
	}
};
