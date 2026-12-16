import * as fs from 'fs';
import { RUN, STATE, ensure, read_json, save_json, uuid } from './common.uc';

// Presentation metadata only. No dependence on a live lease, peer list or
// gateway revision. An offline device must still be editable and removable.
const FILE = STATE + '/device-aliases.json';
const LIMIT = 256;
// Compile these expressions once. ucode recompiles inline expressions for
// every record, which is expensive on a full list in an rpcd handler.
const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const PEER = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const UTF8 = /^([ -~]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3})+$/;
const INVALID = /\xc2[\x80-\x9f]|\xe0[\x80-\x9f]|\xed[\xa0-\xbf]|\xf0[\x80-\x8f]|\xf4[\x90-\xbf]|\xe2\x80[\xa8-\xae]|\xe2\x81[\xa6-\xa9]/;
const EDGE_SPACES = /^( |\xc2\xa0|\xe3\x80\x80|\xe2\x80[\x80-\x8b\xaf]|\xe2\x81\x9f|\xe1\x9a\x80|\xef\xbb\xbf)+|( |\xc2\xa0|\xe3\x80\x80|\xe2\x80[\x80-\x8b\xaf]|\xe2\x81\x9f|\xe1\x9a\x80|\xef\xbb\xbf)+$/g;
const CONTINUATION = /[\x80-\xbf]/g;

function identity(kind, id) {
	if (type(id) != 'string' || index(id, '\x00') >= 0) die('设备标识无效。');
	if (kind === 'lan') {
		if (index(id, ':') < 0) id = replace(id, /-/g, ':');
		if (!match(id, MAC)) die('请输入有效的 MAC 地址。');
		id = uc(id);
		if (id == '00:00:00:00:00:00' || (int(substr(id, 0, 2), 16) & 1)) die('请使用单播设备的 MAC 地址。');
		return id;
	}
	if (kind === 'peer' && length(id) <= 64 && match(id, PEER)) return id;
	die('设备类型或节点 ID 无效。');
}

function label(name) {
	if (type(name) != 'string') die('设备别名必须是文本。');
	if (name === '') return '';
	// ucode strings are byte-oriented. Reject malformed UTF-8, control and
	// bidi override characters, then count code points, not encoded bytes.
	if (length(name) > 1024 || index(name, '\x00') >= 0 || !match(name, UTF8) || match(name, INVALID))
		die('设备别名含无效字符。');
	name = replace(name, EDGE_SPACES, '');
	if (!length(name) || length(replace(name, CONTINUATION, '')) > 48) die('设备别名须为 1 到 48 个字符，不能全为空格。');
	return name;
}

export function aliases() {
	let meta = fs.lstat(FILE);
	if (!meta) return { revision: '0', entries: [] };
	// Never silently replace a damaged store with an empty set on the next edit.
	let data = meta.type == 'file' && meta.size <= 131072 ? read_json(FILE, null) : null;
	if (type(data) != 'object' || length(keys(data)) != 2 || type(data.revision) != 'string' ||
	    length(data.revision) != 24 || !match(data.revision, /^[a-f0-9]+$/) ||
	    type(data.entries) != 'array' || length(data.entries) > LIMIT) die('设备别名文件损坏，请检查后重试。');
	let seen = {};
	for (let entry in data.entries) {
		if (type(entry) != 'object' || length(keys(entry)) != 3 || entry.id !== identity(entry.kind, entry.id) ||
		    entry.name === '' || entry.name !== label(entry.name)) die('设备别名记录无效。');
		let key = entry.kind + ':' + entry.id;
		if (seen[key]) die('设备别名记录重复。');
		seen[key] = true;
	}
	return data;
};

function update(revision, kind, id, name) {
	let data = aliases();
	if (revision !== data.revision) die('设备别名已被修改，请重新加载后再保存。');
	let entries = data.entries;
	let i = index(map(entries, (e) => e.kind == kind && e.id === id), true);
	if (i < 0) {
		if (name === '') return data;
		if (length(entries) >= LIMIT) die('最多保存 256 个设备别名。');
		push(entries, { kind, id, name });
	} else if (name === '') {
		splice(entries, i, 1);
	} else {
		if (entries[i].name === name) return data;
		entries[i].name = name;
	}
	data.revision = uuid();
	save_json(FILE, data);
	return data;
}

export function alias_set(data, session) {
	if (type(session) != 'string' || length(session) != 32 || !match(session, /^[a-f0-9]{32}$/) || session == '00000000000000000000000000000000')
		die('请重新登录 LuCI。');
	if (type(data) != 'object' || type(data.revision) != 'string' || length(keys(data)) != 4) die('设备别名请求无效。');
	let id = identity(data.kind, data.id), name = label(data.name);
	ensure();
	// Lock a separate inode: save_json() atomically replaces the data file.
	let lock = fs.open(RUN + '/device-aliases.lock', 'a');
	if (!lock) die('无法打开设备别名锁。');
	let result;
	try {
		if (!lock.lock('xn')) die('设备别名正在保存，请稍后重试。');
		result = update(data.revision, data.kind, id, name);
	} catch (e) {
		lock.close();
		die(e.message || '无法保存设备别名。');
	}
	lock.close();
	return result;
};
