import { sha256 } from 'digest';
import { command_json, cidr, overlaps, stable } from './common.uc';

// Only query the kernel FIB. No probe packets are sent to local devices.
// Skip the network/broadcast addresses and the router's own interface IPs.
function samples(prefix, local) {
	let parts = split(cidr(prefix), '/'), lo = iptoarr(parts[0]), hi = iptoarr(parts[0]);
	let bits = length(lo) * 8, n = int(parts[1]), last = length(lo) - 1;
	if (n == bits) return local[parts[0]] ? [] : [parts[0]];
	for (let i = 0; i <= last; i++)
		hi[i] |= (1 << min(8, max(0, (i + 1) * 8 - n))) - 1;
	if (n < bits - 1) { lo[last]++; hi[last]--; }
	let out = [];
	for (let side in [lo, hi]) {
		let step = side == lo ? 1 : -1;
		for (let i = 0; i < 8 && side[last] >= 0 && side[last] <= 255; i++, side[last] += step) {
			let ip = arrtoip(side);
			if (!overlaps(prefix, ip)) break;
			if (local[ip]) continue;
			if (index(out, ip) < 0) push(out, ip);
			break;
		}
	}
	return out;
}

function uncertain(message, mixed) {
	return { state: mixed ? 'ambiguous' : 'unknown', message };
}

function width(dst, v6) {
	if (dst == 'default') return 0;
	let parts = split(dst, '/');
	return length(parts) == 2 ? int(parts[1]) : (v6 ? 128 : 32);
}

// A route-get for one address can conceal a more specific route inside
// the grant. Require a single covering route and inspect all subprefixes.
function covering(routes, target, v6) {
	let n = width(target, v6), best = -1, metric = 0, parents = [], children = [];
	if (type(routes) != 'array') return uncertain('无法读取主路由表');
	for (let r in routes) {
		if (!r.dst || (r.dst != 'default' && !overlaps(target, r.dst))) continue;
		let w = width(r.dst, v6), cost = int(r.metric || 0);
		if (w > n) { push(children, r); continue; }
		if (w < best || (w == best && cost > metric)) continue;
		if (w > best || cost < metric) { parents = []; best = w; metric = cost; }
		push(parents, r);
	}
	if (!length(parents)) return uncertain('未找到覆盖目标的本地路由');
	let dev = parents[0].dev;
	for (let r in [...parents, ...children]) {
		if (length(r.nexthops || []) || r.nhid || r.dev != dev)
			return uncertain('目标存在多个出口，请拆分网段或手动核对', true);
		if (!dev || (r.type && r.type != 'unicast') || index(r.flags || [], 'linkdown') >= 0)
			return uncertain('目标包含不可转发的路由');
	}
	return { device: dev };
}

function lookup(ctx, target, source) {
	let a = ctx.cfg.access, v6 = index(target, ':') >= 0;
	if (v6 && !ctx.read6) {
		ctx.main6 = command_json(['/sbin/ip', '-6', '-j', 'route', 'show', 'table', 'main'], null);
		ctx.read6 = true;
	}
	let base = covering(v6 ? ctx.main6 : ctx.snap.main_routes, target, v6);
	if (base.state) return base;
	let dev = base.device;
	if (dev == 'lo' || dev == a.device || !match(dev, /^[a-zA-Z0-9_.-]{1,15}$/))
		return uncertain('目标未指向可用的本地出口');
	let nets = filter(ctx.snap.interfaces || [], (s) => s.up && (s.l3_device || s.device) == dev &&
		s.interface != a.interface && s.interface != 'loopback' && ctx.names[s.interface]);
	// Dual-stack uplinks often have separate wan and wan6 on one device.
	if (length(nets) > 1) {
		let same = filter(nets, (s) => length(s[v6 ? 'ipv6-address' : 'ipv4-address'] || []) > 0);
		if (length(same)) nets = same;
	}
	if (length(nets) != 1) return uncertain('无法唯一确定 ' + dev + ' 的在线接口', length(nets) > 1);
	let via = nets[0].interface, zones = filter(ctx.env.zones, (z) => index(z.networks, via) >= 0);
	if (length(zones) != 1 || zones[0].name == a.zone || !zones[0].name)
		return uncertain('无法唯一确定 ' + via + ' 的本地防火墙区域', length(zones) > 1);
	let dsts = samples(target, ctx.local);
	let srcs = samples(source == '*' ? (v6 ? 'fd7a:115c:a1e0::/48' : '100.64.0.0/10') : source, ctx.local);
	if (!length(dsts) || !length(srcs)) return uncertain('目标或来源为网关本机地址，无法核对转发出口');
	for (let dst in dsts) for (let src in srcs) {
		if (ctx.left <= 0) return { ...uncertain('单次核对数量已达上限，请分批预览'), limited: true };
		ctx.left--;
		let rows = command_json(['/sbin/ip', v6 ? '-6' : '-4', '-j', 'route', 'get', dst, 'from', src, 'iif', a.device], null);
		if (type(rows) != 'array' || length(rows) != 1 || !rows[0].dev ||
		    (rows[0].type && rows[0].type != 'unicast')) return uncertain('无法核对 Tailnet 入站路由');
		if (rows[0].dev != dev) return uncertain('入站策略路由与主路由出口不一致，请手动核对', true);
	}
	return { state: 'detected', via, device: dev, zone: zones[0].name, message: via + ' · ' + dev + ' · ' + zones[0].name };
}

export function inspect_inbound(cfg, env, snap, warnings, edits) {
	let ctx = { cfg, env, snap, left: 64, local: {}, names: {} }, cache = {}, rules = [], routes = [];
	for (let iface in env.interfaces) ctx.names[iface.name] = true;
	for (let net in snap.interfaces || []) for (let k in ['ipv4-address', 'ipv6-address'])
		for (let addr in net[k] || []) if (addr.address) ctx.local[addr.address] = true;
	for (let ip in snap.node?.ips || []) ctx.local[ip] = true;
	function detect(target, source) {
		let key = target + ' ' + source;
		if (!cache[key]) {
			try { cache[key] = lookup(ctx, target, source); }
			catch (e) { cache[key] = uncertain('无法解析出口，请检查地址与路由'); }
		}
		return cache[key];
	}
	// Reserve the bounded probe budget for edits first. Never let a long
	// list of historical grants bypass validation of a new grant.
	if (edits) for (let i, r in cfg.access.inbound_rules)
		if (edits[i] && (cfg.access.subnet_access || r.via == ':auto')) detect(r.target, r.source);
	let count = 0;
	for (let i, r in cfg.access.inbound_rules) {
		let d = detect(r.target, r.source);
		let row = { ...d, source: r.source, target: r.target, configured: r.via };
		if (d.state == 'detected') {
			row.state = r.via == ':auto' || r.via == d.via || r.via == '@' + d.zone ? 'match' : 'mismatch';
			if (row.state == 'mismatch') row.message = '已选 ' + r.via + '，实际出口为 ' + d.message;
		}
		if (!cfg.access.subnet_access && r.via != ':auto') row.state = 'disabled';
		if (row.state != 'match' && row.state != 'disabled') {
			if (++count <= 5) push(warnings, '反向规则 ' + (i + 1) + '（' + r.target + '）：' + row.message);
		}
		push(rules, row);
	}
	if (count > 5) push(warnings, '另有 ' + (count - 5) + ' 条反向规则需核对出口。');
	for (let target in cfg.node.advertise_routes) push(routes, { target, ...detect(target, '*') });
	return { routes, rules };
};

// Existing mismatches are reported but never silently moved to a different
// network. Pin automatic choices to explicit interfaces at the plan boundary.
export function resolve_inbound(cfg, env, snap, warnings, impacts) {
	let pins = [], old = {};
	if (env.value.access.subnet_access) for (let r in env.value.access.inbound_rules) {
		let key = stable(r);
		old[key] = (old[key] || 0) + 1;
	}
	let edits = map(cfg.access.inbound_rules, (r) => {
		let key = stable(r);
		if (!old[key]) return true;
		old[key]--;
		return false;
	});
	let inbound = inspect_inbound(cfg, env, snap, warnings, edits);
	for (let i, row in inbound.rules) {
		let r = cfg.access.inbound_rules[i], label = '反向规则 ' + (i + 1) + '（' + r.target + '）';
		if (r.via == ':auto') {
			if (row.state != 'match') die(label + ' 无法自动识别出口：' + row.message);
			r.via = row.via;
			push(pins, [i, r, row.device, row.zone]);
			push(impacts, label + ' 将固定到 ' + row.message);
		} else if (!edits[i]) continue;
		else if (row.limited && cfg.access.subnet_access) die(label + ' ' + row.message);
		else if (row.state == 'mismatch') die(label + ' 的出口与路由不符：' + row.message);
	}
	return { inbound, egress_token: length(pins) ? sha256(stable([env.revision, cfg.access.device, cfg.access.zone, cfg.access.subnet_access, pins])) : null };
};
