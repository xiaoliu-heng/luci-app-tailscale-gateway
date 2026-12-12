import * as fs from 'fs';
import { ROOT, RUN, STATE, ensure, equal, revision, save_json } from '../root/usr/share/tailscale-gateway/common.uc';
import { aliases, alias_set } from '../root/usr/share/tailscale-gateway/aliases.uc';

if (!ROOT || index(ROOT, '/tmp/') != 0) die('Isolated fixture required');
const FILE = STATE + '/device-aliases.json';
const SESSION = '1234567890abcdef1234567890abcdef';
const MAC = '02:AB:CD:EF:01:23';
const PEER = 'nTest_1-CNTRL';
function check(ok, message) {
	if (!ok) die('FAIL ' + message);
	print('PASS ' + message + '\n');
}
function rejected(fn) {
	try { fn(); } catch (e) {
		if (!e.message || match(e.message, /[<>[:cntrl:]]/)) die('Unsafe error message');
		return true;
	}
	return false;
}
function change(v, kind, id, name) {
	return alias_set({ revision: v.revision, kind, id, name }, SESSION);
}

ensure();
let before = revision(), start = aliases();
check(!fs.access(FILE) && type(start.revision) == 'string' && equal(start.entries, []), 'read an empty store without creating it');
let request = { revision: start.revision, kind: 'lan', id: MAC, name: 'Media TV' };
for (let sid in [null, '', '00000000000000000000000000000000', 'bad', 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'])
	if (!rejected(() => alias_set(request, sid))) die('Invalid session accepted');
check(!fs.access(FILE), 'reject missing, invalid and anonymous sessions before writing');

let first = change(start, 'lan', '02-ab-cd-ef-01-23', '  卧室 电视 📺　');
check(first.revision !== start.revision && equal(first.entries, [{ kind: 'lan', id: MAC, name: '卧室 电视 📺' }]) &&
	equal(aliases(), first) && (fs.stat(FILE).mode & 0777) == 0600, 'persist normalized offline MAC, UTF-8 label and private mode');
check(rejected(() => change(start, 'peer', PEER, 'stale')) && equal(aliases(), first), 'stale revision cannot replace another edit');
let lock = fs.open(RUN + '/device-aliases.lock', 'a');
check(lock.lock('xn') && rejected(() => change(first, 'peer', PEER, 'busy')) && equal(aliases(), first), 'concurrent writer fails without changing data');
lock.close();
let next = change(first, 'lan', '02:ab:cd:ef:01:23', 'Living Room');
check(length(next.entries) == 1 && next.entries[0].name == 'Living Room' &&
	equal(change(next, 'lan', MAC, 'Living Room'), next), 'rename a normalized MAC in place and skip identical writes');
let full = '';
for (let i = 0; i < 48; i++) full += '测';
let peer = change(next, 'peer', PEER, full);
let other = change(peer, 'peer', lc(PEER), 'Other Device');
check(length(other.entries) == 3 && other.entries[1].name === full && other.entries[2].id === lc(PEER),
	'offline peer IDs preserve case and 48 Unicode characters');

let raw = fs.readfile(FILE);
for (let bad in [null, false, '', '*', '10.30.0.1', '00:00:00:00:00:00', 'FF:FF:FF:FF:FF:FF', '01:00:5E:00:00:01', '02:00:00-00-00-00', MAC + '\x00x'])
	if (!rejected(() => change(other, 'lan', bad, 'x'))) die('Invalid MAC accepted');
for (let bad in [null, false, '', '_notPeer', 'path/../escape', '<html>', '100.64.0.1', 'peer\n', PEER + '\x00x', sprintf('%065d', 1)])
	if (!rejected(() => change(other, 'peer', bad, 'x'))) die('Invalid peer ID accepted');
for (let bad in [null, 0, [], '  ', '　', '　 \u00a0', full + 'x', 'bad\x00', '<tag>\n', '\t', '\x7f', '\u0085', '\u202e', '\x80', '\xc0\xaf', '\xed\xa0\x80'])
	if (!rejected(() => change(other, 'peer', PEER, bad))) die('Invalid display name accepted');
check(rejected(() => change(other, 'ip', MAC, 'changed')) &&
	rejected(() => alias_set({ ...request, revision: other.revision, extra: true }, SESSION)) &&
	fs.readfile(FILE) === raw, 'reject invalid identities, requests, invisible names and controls without mutating storage');
let removed = change(other, 'peer', PEER, '');
check(length(removed.entries) == 2 && removed.entries[1].id === lc(PEER) &&
	equal(removed, change(removed, 'peer', PEER, '')), 'explicit empty string removes only the selected identity; absent deletion is idempotent');
check(revision() === before && !length(fs.glob(FILE + '.*.new') || []), 'alias edits leave the gateway revision unchanged and no staging files behind');

let many = { revision: removed.revision, entries: [] };
for (let i = 0; i < 256; i++) push(many.entries, { kind: 'peer', id: 'n' + i, name: 'Test' });
save_json(FILE, many);
check(rejected(() => change(many, 'peer', PEER, 'Overflow')), 'reject entry 257');
let renamed = change(many, 'peer', 'n0', 'Renamed');
let freed = change(renamed, 'peer', 'n1', '');
check(renamed.entries[0].name == 'Renamed' && length(freed.entries) == 255, 'allow edits and deletion at capacity');
for (let bad in ['{', '{}', sprintf('%J', { revision: freed.revision, entries: [freed.entries[0], freed.entries[0]] })]) {
	fs.writefile(FILE, bad);
	if (!rejected(aliases) || !rejected(() => change(freed, 'peer', PEER, 'x')) || fs.readfile(FILE) !== bad) die('Damaged store overwritten');
}
fs.unlink(FILE);
check(revision() === before, 'damaged or duplicate alias records fail closed without touching network settings');
