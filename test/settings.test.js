'use strict';

// Bug 8: lib/settings.js wrote the merged settings to /tmp/red-settings.json. Nothing read that
// file; it held credentialSecret for every local user to read, and on openccu-lite it belonged
// to the addon's own user, so a start as root (an update's installer) failed to open it in the
// sticky /tmp and Node-RED did not start. settings.js may write its own etc/settings.json (the
// logging key migration) and nothing else.
// Run with `node --test test/` (npm run test:unit).

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

const MODULE = path.join(__dirname, '..', 'addon_files', 'redmatic', 'lib', 'settings.js');
const ADDON = '/usr/local/addons/redmatic';
const NODE_RED_DEFAULTS = ADDON + '/lib/node_modules/node-red/settings.js';
const SETTINGS_JSON = ADDON + '/etc/settings.json';
const LOGGER = ADDON + '/lib/logger.js';
const CCU_AUTH = ADDON + '/lib/ccu-auth.js';
const EDITOR_SSO = ADDON + '/lib/editor-sso.js';
const CONTEXT_DIR = ADDON + '/lib/context-dir.js';
const CONTEXT_STORE = ADDON + '/lib/context-store.js';
const NPM_CACHE = ADDON + '/lib/npm-cache.js';
// lib/settings.js resolves it from node-red's directory; the stub stands in for the request itself
const NODE_RED_UTIL = '@node-red/util';

// settings.js requires these by their absolute paths on the box; stand in for them here
const STUBS = [NODE_RED_DEFAULTS, SETTINGS_JSON, LOGGER, CCU_AUTH, CONTEXT_DIR, CONTEXT_STORE, NPM_CACHE, NODE_RED_UTIL];
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    return STUBS.includes(request) ? request : resolve.call(this, request, ...rest);
};

function stub(file, exports) {
    require.cache[file] = {id: file, filename: file, loaded: true, exports};
}

// Node-RED's util as settings.js finds it: hooks that take the palette hook and do nothing else
stub(NODE_RED_UTIL, {hooks: {has: () => false, add: () => {}}});

// a fresh settings.js with `stored` as etc/settings.json; returns the export and every path written
// `ccuAuth`: what lib/ccu-auth.js exports on the pretend box (tokenHeader only on openccu-lite)
const clone = o => JSON.parse(JSON.stringify(o));

// `checked`: what lib/context-dir.js's checkStores was handed (B-18), the stores as Node-RED gets them
let checked;
// `wrapped`: the stores lib/context-store.js's wrapStores was handed, after context-dir.js's check
let wrapped;
function loadWith(t, stored, ccuAuth = {type: 'credentials'}) {
    checked = [];
    wrapped = [];
    stub(CONTEXT_DIR, {checkStores: stores => checked.push(clone(stores))});
    stub(CONTEXT_STORE, {wrapStores: stores => wrapped.push({stores: clone(stores), checkedBefore: checked.length})});
    stub(NODE_RED_DEFAULTS, {logging: {console: {level: 'info'}}, editorTheme: {}});
    stub(CCU_AUTH, Object.assign({}, ccuAuth));
    stub(SETTINGS_JSON, stored);
    stub(LOGGER, {logging: {syslog: {level: 'info'}}});
    const written = [];
    // no credentials.key, no settings-user.js on the pretend box
    t.mock.method(fs, 'existsSync', () => false);
    t.mock.method(fs, 'writeFileSync', file => {
        written.push(String(file));
    });
    delete require.cache[MODULE];
    const settings = require(MODULE);
    delete require.cache[MODULE];
    t.mock.restoreAll();
    return {settings, written};
}

test('a plain start writes no file', t => {
    const {settings, written} = loadWith(t, {logging: {syslog: {level: 'warn'}}});
    assert.deepStrictEqual(written, []);
    assert.strictEqual(settings.contextStorage.default.module, 'memory');
});

test('the logging key migration writes etc/settings.json and nothing else', t => {
    const {settings, written} = loadWith(t, {logging: {ain: {level: 'debug'}}});
    assert.deepStrictEqual(written, [SETTINGS_JSON]);
    assert.strictEqual(settings.logging.syslog.level, 'debug');
});

// task 24: Node-RED deprecates httpRoot ("Use of httpRoot is DEPRECATED" at every start); a stored
// settings.json with httpRoot alone is moved to httpAdminRoot + httpNodeRoot once
test('httpRoot alone becomes httpAdminRoot and httpNodeRoot, written once', t => {
    const {settings, written} = loadWith(t, {httpRoot: '/addons/red', logging: {syslog: {level: 'info'}}});
    assert.deepStrictEqual(written, [SETTINGS_JSON]);
    assert.strictEqual(settings.httpRoot, undefined);
    assert.strictEqual(settings.httpAdminRoot, '/addons/red');
    assert.strictEqual(settings.httpNodeRoot, '/addons/red');
    // already migrated (or set by hand): nothing written, nothing changed
    const again = loadWith(t, {httpAdminRoot: '/addons/red', httpNodeRoot: '/addons/red', logging: {syslog: {level: 'info'}}});
    assert.deepStrictEqual(again.written, []);
    assert.strictEqual(again.settings.httpAdminRoot, '/addons/red');
    // a user who set httpRoot beside one of the new keys keeps his settings as they are
    const mixed = loadWith(t, {httpRoot: '/addons/red', httpNodeRoot: '/red', logging: {syslog: {level: 'info'}}});
    assert.deepStrictEqual(mixed.written, []);
    assert.strictEqual(mixed.settings.httpRoot, '/addons/red');
});

// Bug 14: on openccu-lite the editor signs in with the system's session; a Node-RED token the browser
// kept from an earlier form login made Node-RED show its login dialog over the workspace. The editor
// page gets lib/editor-sso.js, which drops that token, and only where the single sign-on is on.
const REGA = {adminAuth: {type: 'rega', sessionExpiryTime: 86400}, editorTheme: {projects: {enabled: false}}};

test('openccu-lite with the session header: the editor page gets editor-sso.js first', t => {
    const {settings} = loadWith(t, clone(REGA), {type: 'credentials', tokenHeader: 'x-occulite-session'});
    assert.deepStrictEqual(settings.editorTheme.page.scripts, [EDITOR_SSO]);
    assert.strictEqual(settings.editorTheme.projects.enabled, false);
    assert.strictEqual(settings.adminAuth.sessionExpiryTime, 86400);
});

test('openccu-lite with the cookie hook (an older image) gets it too', t => {
    const {settings} = loadWith(t, clone(REGA), {type: 'credentials', tokenHeader: 'cookie'});
    assert.deepStrictEqual(settings.editorTheme.page.scripts, [EDITOR_SSO]);
});

test('page scripts of the stored settings are kept, and editor-sso.js is not added twice', t => {
    const stored = clone(REGA);
    stored.editorTheme.page = {scripts: ['/usr/local/addons/redmatic/etc/mine.js', EDITOR_SSO]};
    const {settings} = loadWith(t, stored, {type: 'credentials', tokenHeader: 'x-occulite-session'});
    assert.deepStrictEqual(settings.editorTheme.page.scripts, ['/usr/local/addons/redmatic/etc/mine.js', EDITOR_SSO]);
    const one = clone(REGA);
    one.editorTheme.page = {scripts: '/usr/local/addons/redmatic/etc/mine.js'};
    assert.deepStrictEqual(loadWith(t, one, {type: 'credentials', tokenHeader: 'cookie'}).settings.editorTheme.page.scripts,
        [EDITOR_SSO, '/usr/local/addons/redmatic/etc/mine.js']);
});

test('a CCU (no tokenHeader) and a Node-RED login of its own get no script', t => {
    assert.strictEqual(loadWith(t, clone(REGA)).settings.editorTheme.page, undefined);
    const own = {adminAuth: {type: 'credentials', users: []}};
    assert.strictEqual(loadWith(t, own, {type: 'credentials', tokenHeader: 'cookie'}).settings.editorTheme.page, undefined);
});

// B-18: the context stores are checked once, after the default store was resolved, so the store
// Node-RED loads as 'default' is among them
test('the context stores are handed to context-dir.js as Node-RED gets them', t => {
    const {settings} = loadWith(t, {
        contextStorage: {
            default: {module: 'file'},
            file: {module: 'localfilesystem', config: {dir: '/media/usb0/redmatic', flushInterval: 30}}
        }
    });
    assert.strictEqual(checked.length, 1);
    assert.deepStrictEqual(Object.keys(checked[0]).sort(), ['default', 'memory']);
    assert.strictEqual(checked[0].default.config.dir, '/media/usb0/redmatic');
    assert.strictEqual(settings.contextStorage.default.module, 'localfilesystem');
});

// the file stores go to lib/context-store.js after context-dir.js has pointed them at a usable
// directory, so the wrapped store writes where Node-RED would
test('the context stores are handed to context-store.js after the directory check', t => {
    loadWith(t, {
        contextStorage: {
            default: {module: 'memory'},
            file: {module: 'localfilesystem', config: {dir: '/usr/local/addons/redmatic/var', flushInterval: 300}}
        }
    });
    assert.strictEqual(wrapped.length, 1);
    assert.strictEqual(wrapped[0].checkedBefore, 1);
    assert.strictEqual(wrapped[0].stores.file.module, 'localfilesystem');
    assert.strictEqual(wrapped[0].stores.file.config.flushInterval, 300);
});

// npm's cache in RAM (bin/redmaticLoader exported it): Node-RED's exec.run is wrapped so the cache is
// emptied after each palette npm run; on the storage (no such variable) nothing is wrapped
test('a RAM npm cache gets emptied after npm runs, the storage leaves exec alone', t => {
    const exec = {run: () => Promise.resolve()};
    const wrapped = [];
    stub(NODE_RED_UTIL, {exec});
    stub(NPM_CACHE, {emptyAfterNpm: (e, dir) => wrapped.push([e, dir]) > 0});
    const saved = process.env.npm_config_cache;
    t.after(() => {
        if (saved === undefined) {
            delete process.env.npm_config_cache;
        } else {
            process.env.npm_config_cache = saved;
        }
    });
    process.env.npm_config_cache = '/tmp/redmatic-npm-cache-30000';
    loadWith(t, {});
    assert.deepStrictEqual(wrapped, [[exec, '/tmp/redmatic-npm-cache-30000']]);
    // npm's own variable (a test run under npm sets it) or none: not ours
    process.env.npm_config_cache = '/root/.npm';
    loadWith(t, {});
    delete process.env.npm_config_cache;
    loadWith(t, {});
    assert.strictEqual(wrapped.length, 1);
});

// The palette's npm --engine-strict fails every install once one package in var/ names an older
// Node.js range (EBADENGINE, forum 2026-11-29): a preInstall hook drops that flag and nothing else.
// Tested against Node-RED's real hooks module: the installer reads triggerPayload.args after the hook.
test('the palette\'s preInstall hook drops --engine-strict and keeps every other argument', async t => {
    // by its path: the bare name is the stub's
    const {hooks} = require(path.join(__dirname, '..', 'node_modules', '@node-red', 'util'));
    hooks.clear();
    t.after(() => hooks.clear());
    stub(NODE_RED_UTIL, {hooks});
    loadWith(t, {});
    loadWith(t, {});
    assert.ok(hooks.has('preInstall.redmatic'));
    // as @node-red/registry/lib/installer.js builds it (Node-RED 5.0)
    const payload = {
        module: 'redmatic-homekit', version: '4.2.1', dir: '/usr/local/addons/redmatic/var', isUpgrade: true,
        args: ['--no-audit', '--no-update-notifier', '--no-fund', '--save', '--save-prefix=~', '--omit=dev', '--engine-strict']
    };
    const result = await hooks.trigger('preInstall', payload);
    assert.notStrictEqual(result, false, 'the install goes ahead');
    assert.deepStrictEqual(payload.args, ['--no-audit', '--no-update-notifier', '--no-fund', '--save', '--save-prefix=~', '--omit=dev']);
    // loaded twice, registered once: a second hook would not change the result, but a label twice throws
    payload.args = ['--engine-strict', '--x'];
    await hooks.trigger('preInstall', payload);
    assert.deepStrictEqual(payload.args, ['--x']);
    // no args (another hook removed them): left alone
    const none = {module: 'x'};
    await hooks.trigger('preInstall', none);
    assert.strictEqual(none.args, undefined);
});

test('a Node-RED without hooks: the start goes on, the flag stays', t => {
    stub(NODE_RED_UTIL, {exec: {}});
    const warn = t.mock.method(console, 'warn', () => {});
    const {settings} = loadWith(t, {});
    assert.ok(settings);
    assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /keep npm's --engine-strict/);
});
