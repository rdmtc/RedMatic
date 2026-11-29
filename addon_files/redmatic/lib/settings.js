const fs = require('fs');

const defaults = require('/usr/local/addons/redmatic/lib/node_modules/node-red/settings.js');
const settings = require('/usr/local/addons/redmatic/etc/settings.json');
const logging = require('/usr/local/addons/redmatic/lib/logger.js');

// Migration: logging key was named "console" (1.x) and "ain" (2.x - 8.x)
if (!settings.logging) {
    settings.logging = {};
}
let loggingMigrated = false;
if (settings.logging.console) {
    settings.logging.syslog = settings.logging.console;
    delete settings.logging.console;
    loggingMigrated = true;
}
if (settings.logging.ain) {
    settings.logging.syslog = settings.logging.ain;
    delete settings.logging.ain;
    loggingMigrated = true;
}
// Migration: httpRoot is deprecated in Node-RED ("Use of httpRoot is DEPRECATED" at every start,
// task 24); the default settings carry httpAdminRoot and httpNodeRoot since 9.15.3. A stored
// settings.json that has httpRoot alone gets both from it, once.
if (settings.httpRoot !== undefined && settings.httpAdminRoot === undefined && settings.httpNodeRoot === undefined) {
    settings.httpAdminRoot = settings.httpRoot;
    settings.httpNodeRoot = settings.httpRoot;
    delete settings.httpRoot;
    loggingMigrated = true;
}
if (loggingMigrated) {
    fs.writeFileSync('/usr/local/addons/redmatic/etc/settings.json', JSON.stringify(settings, null, '  '));
}

// Credentials encryption key
if (fs.existsSync('/usr/local/addons/redmatic/etc/credentials.key')) {
    settings.credentialSecret = fs.readFileSync('/usr/local/addons/redmatic/etc/credentials.key').toString();
}

// Logging
delete defaults.logging.console;
Object.assign(logging.logging.syslog, settings.logging.syslog);

// Projects feature (git is bundled with the addon)
if (!defaults.editorTheme) {
    defaults.editorTheme = {};
}
if (!defaults.editorTheme.projects) {
    defaults.editorTheme.projects = {};
}
defaults.editorTheme.projects.enabled = defaults.editorTheme.projects.enabled || false;

// Inject sessionExpiryTime to CCU Authentication. lib/ccu-auth.js keeps the
// ReGaHSS path of a CCU and uses the box's own users (/api/auth/v1) on an
// openccu-lite, decided at runtime - the stored settings are the same on both.
if (settings.adminAuth && settings.adminAuth.type === 'rega') {
    const ccuAuth = require('/usr/local/addons/redmatic/lib/ccu-auth.js');
    if (settings.adminAuth.sessionExpiryTime) {
        ccuAuth.sessionExpiryTime = settings.adminAuth.sessionExpiryTime;
    }
    settings.adminAuth = ccuAuth;
}

// Context Storage
if (!settings.contextStorage) {
    settings.contextStorage = {};
}
if (!settings.contextStorage.default) {
    settings.contextStorage.default = {};
}
if (!settings.contextStorage.default.module) {
    settings.contextStorage.default.module = 'memory';
}
if (settings.contextStorage.default.module === 'localfilesystem') {
    settings.contextStorage.default.module = 'file';
}

if (settings.contextStorage.default.module !== 'file' && settings.contextStorage.default.module !== 'memory') {
    settings.contextStorage.default.module = 'memory';
}

if (!settings.contextStorage.memory) {
    settings.contextStorage.memory = {
        'module': 'memory'
    }
}
if (!settings.contextStorage.file) {
    settings.contextStorage.file = {
        'module': 'localfilesystem',
        config: {
            dir: '/usr/local/addons/redmatic/var',
            flushInterval: 30
        }
    }
}

const defaultContextStorage = Object.assign({}, settings.contextStorage[settings.contextStorage.default.module]);
delete settings.contextStorage[settings.contextStorage.default.module];
settings.contextStorage.default = defaultContextStorage;

// A file store in a directory Node-RED may not use (the USB stick of a CCU3 setting, confined on
// openccu-lite without the stick, or no stick plugged in) would stop Node-RED's start: such a store
// uses var/ for this run, with a loud log line (B-18). The setting itself is not changed.
require('/usr/local/addons/redmatic/lib/context-dir.js').checkStores(settings.contextStorage);

// A file store rewrites a whole scope file at every flush once anything in it was set, also when
// the value set is the one it already held: such a flush is skipped (lib/context-store.js), so a
// flow that stores the same state on every event no longer rewrites global.json all day.
require('/usr/local/addons/redmatic/lib/context-store.js').wrapStores(settings.contextStorage);

// npm's cache in RAM (settings page, exported by bin/redmaticLoader): emptied right after every
// palette install, update or removal, so it takes RAM only while one runs (lib/npm-cache.js).
if (process.env.npm_config_cache && process.env.npm_config_cache.startsWith('/tmp/redmatic-npm-cache-')) {
    const npmCache = require('/usr/local/addons/redmatic/lib/npm-cache.js');
    let exec;
    try {
        // Node-RED's own copy (nested below node-red or hoisted, as npm laid it out)
        exec = require(require.resolve('@node-red/util', {paths: ['/usr/local/addons/redmatic/lib/node_modules/node-red']})).exec;
    } catch {}
    if (!npmCache.emptyAfterNpm(exec, process.env.npm_config_cache)) {
        console.warn('[redmatic] npm cache in RAM: Node-RED\'s exec.run not found, the cache is emptied at the next start only');
    }
}

// Node-RED's palette runs npm with --engine-strict. npm then checks the engines field of every package
// in var/, not only of the one it installs: a single node of the user's that names an older Node.js
// range (">=12 <25", say) makes every install and update in the palette fail with EBADENGINE. The
// preInstall hook drops that one flag, all other arguments stay; npm warns about such a package, as it
// does without the flag. A Node-RED without the hooks keeps the flag, with a log line.
try {
    const {hooks} = require(require.resolve('@node-red/util', {paths: ['/usr/local/addons/redmatic/lib/node_modules/node-red']}));
    if (!hooks.has('preInstall.redmatic')) {
        hooks.add('preInstall.redmatic', event => {
            if (event && Array.isArray(event.args)) {
                event.args = event.args.filter(arg => arg !== '--engine-strict');
            }
        });
    }
} catch (err) {
    console.warn(`[redmatic] palette installs keep npm's --engine-strict: ${err.message}`);
}

const result = Object.assign(
    defaults,
    settings,
    logging
);

// User settings overrides (#353, #50): etc/settings-user.js is not part of
// the addon package, so it survives updates. It is merged last - anything
// Node-RED's settings know (https/TLS, httpStatic, ...) can be set there
// without patching addon files.
if (fs.existsSync('/usr/local/addons/redmatic/etc/settings-user.js')) {
    Object.assign(result, require('/usr/local/addons/redmatic/etc/settings-user.js'));
}

// openccu-lite's single sign-on (lib/ccu-auth.js sets tokenHeader there): the editor page gets
// lib/editor-sso.js, which drops a stale Node-RED token the browser kept from an earlier login in
// Node-RED's own form - sent over the comms socket, it made Node-RED show its login dialog over the
// loaded workspace (bug 14). Added after settings-user.js, so an editorTheme set there keeps it.
const editorSsoScript = '/usr/local/addons/redmatic/lib/editor-sso.js';
if (result.adminAuth && result.adminAuth.tokenHeader) {
    const editorTheme = Object.assign({}, result.editorTheme);
    editorTheme.page = Object.assign({}, editorTheme.page);
    const scripts = [].concat(editorTheme.page.scripts || []);
    if (!scripts.includes(editorSsoScript)) {
        scripts.unshift(editorSsoScript);
    }
    editorTheme.page.scripts = scripts;
    result.editorTheme = editorTheme;
}

// No copy of the merged settings in /tmp any more (it went to /tmp/red-settings.json until 9.7.1).
// Nothing read it; it held credentialSecret readable for every local user, and on openccu-lite,
// where Node-RED runs as the addon's own user, the file belonged to that user: a start as root
// (an update's installer) could not open it in the sticky /tmp and Node-RED did not start (bug 8).

module.exports = result;
