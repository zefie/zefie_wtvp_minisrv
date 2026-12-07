// --- Username availability cache (added 2026-12-06) ---
// checkUsernameAvailable() used to read + JSON-parse every account file
// on every call (twice per registration), which gets slower as accounts
// pile up. The username set and the reserved-names list are now cached
// in memory and rebuilt only when the accounts directory (or a reserved
// names file) changes, with a TTL as a backstop. Service scripts run
// with the main process's require, so this module-level state persists
// for the life of the minisrv process.
let _wtvr_username_cache = null;   // { rootDir, fingerprint, builtAt, names:Set }
let _wtvr_reserved_cache = null;   // { fingerprint, names:[] }
const _WTVR_CACHE_TTL_MS = 5 * 60 * 1000;

function _wtvr_dir_fingerprint(fs, path, rootDir) {
    // Cheap change detector: entry names + mtimes of the root dir and its
    // immediate subdirectories. A new account (new subdir, or a new file
    // inside one) changes the fingerprint. No file contents are read.
    try {
        const entries = fs.readdirSync(rootDir);
        const parts = [];
        entries.forEach(function (entry) {
            try {
                const st = fs.statSync(rootDir + path.sep + entry);
                parts.push(entry + ":" + st.mtimeMs);
            } catch (e) { /* entry vanished mid-scan; ignore */ }
        });
        return parts.join("|");
    } catch (e) {
        return null;
    }
}

function _wtvr_build_username_set(fs, path, rootDir) {
    const names = new Set();
    const walk = function (dir) {
        let entries;
        try { entries = fs.readdirSync(dir); } catch (e) { return; }
        entries.forEach(function (file) {
            const full = dir + path.sep + file;
            let st;
            try { st = fs.lstatSync(full); } catch (e) { return; }
            if (st.isDirectory()) { walk(full); return; }
            if (!file.match(/user.*\.json/ig)) return;
            try {
                const data = JSON.parse(fs.readFileSync(full, 'Utf8'));
                if (data.subscriber_username) names.add(String(data.subscriber_username).toLowerCase());
            } catch (e) {
                console.error(" # Error parsing Session Data JSON", full, e);
            }
        });
    };
    walk(rootDir);
    return names;
}

function _wtvr_get_username_set(fs, path, rootDir) {
    const now = Date.now();
    const fingerprint = _wtvr_dir_fingerprint(fs, path, rootDir);
    if (_wtvr_username_cache &&
        _wtvr_username_cache.rootDir === rootDir &&
        _wtvr_username_cache.fingerprint === fingerprint &&
        (now - _wtvr_username_cache.builtAt) < _WTVR_CACHE_TTL_MS) {
        return _wtvr_username_cache.names;
    }
    const names = _wtvr_build_username_set(fs, path, rootDir);
    _wtvr_username_cache = { rootDir: rootDir, fingerprint: fingerprint, builtAt: now, names: names };
    return names;
}

function _wtvr_get_reserved_names(fs, files) {
    const parts = [];
    files.forEach(function (v) {
        try { parts.push(v + ":" + fs.statSync(v).mtimeMs); }
        catch (e) { parts.push(v + ":missing"); }
    });
    const fingerprint = parts.join("|");
    if (_wtvr_reserved_cache && _wtvr_reserved_cache.fingerprint === fingerprint) {
        return _wtvr_reserved_cache.names;
    }
    const names = [];
    files.forEach(function (v) {
        try {
            const json = JSON.parse(fs.readFileSync(v));
            json.forEach(function (n) { names.push(n); });
        } catch (e) {
            console.error(" # Error reading reserved names file", v, e);
        }
    });
    _wtvr_reserved_cache = { fingerprint: fingerprint, names: names };
    return names;
}

class WTVRegister {

    fs = require('fs');
    path = require('path');
    minisrv_config = [];
    service_owner = "a minisrv user";
    session_store_dir = null;
    wtvshared = null;

    constructor(minisrv_config, session_store_dir = null) {
        this.minisrv_config = minisrv_config;
        this.service_owner = minisrv_config.config.service_owner || "a minisrv user";
        this.session_store_dir = session_store_dir || this.minisrv_config.config.SessionStore;
        const WTVShared = require("./WTVShared.js")['WTVShared'];
        this.wtvshared = new WTVShared(minisrv_config);
    }

    getServiceOperator(first_letter_lower = false) {
        if (this.service_owner === "a minisrv user") {
            if (first_letter_lower) return "the operator of this service";
            else return "The operator of this service";
        } else {
            return this.service_owner;
        }
    }

    /**
     * Checks if the username is valid according to the configured rules.
     * @param {string} username The username to check
     * @returns {boolean} True if the username is valid, false otherwise
     */
    checkUsernameSanity(username) {
        const regex_str = "^([A-Za-z0-9-\_]{" + this.minisrv_config.config.user_accounts.min_username_length + "," + this.minisrv_config.config.user_accounts.max_username_length + "})$";
        const regex = new RegExp(regex_str);
        return regex.test(username);
    }

    /**
     * Checks if the SSID is already registered.
     * @param {string} ssid The SSID to check
     * @returns {boolean} True if the SSID is available for registration, false if it already has an account registered.
     */
    checkSSIDAvailable(ssid) {
        const directory = this.session_store_dir + this.path.sep + "accounts";
        let available = true;
        if (this.fs.existsSync(directory)) {
            this.fs.readdirSync(directory).forEach(file => {
                if (file.toLowerCase() === ssid.toLowerCase()) {
                    available = false;
                    return false;
                }
            });
        };
        return available;
    }

    /**
     * Checks if the username is already taken.
     * @param {string} username The username to check
     * @param {string} directory The directory to search for user accounts
     * @returns {boolean} True if the username is available, false if it is already taken
     */
    checkUsernameAvailable(username, directory = null) {
        const self = this;
        const uname = String(username || "").toLowerCase();

        // check against reserved name list (cached)
        if (this.minisrv_config.config.user_accounts.reserved_names_files) {
            const reserved_names = _wtvr_get_reserved_names(this.fs, this.minisrv_config.config.user_accounts.reserved_names_files);
            for (let i = 0; i < reserved_names.length; i++) {
                const regex = new RegExp("^" + reserved_names[i] + "$", 'i');
                if (username && username.match(regex)) return false;
            }
        }

        // check against user accounts
        if (directory) {
            // Explicit directory: direct scan, no cache (original behavior).
            let taken = false;
            const scan = function (dir) {
                if (taken || !self.fs.existsSync(dir)) return;
                self.fs.readdirSync(dir).forEach(file => {
                    if (taken) return;
                    const full = dir + self.path.sep + file;
                    if (self.fs.lstatSync(full).isDirectory()) { scan(full); return; }
                    if (!file.match(/user.*\.json/ig)) return;
                    try {
                        const data = JSON.parse(self.fs.readFileSync(full, 'Utf8'));
                        if (data.subscriber_username && String(data.subscriber_username).toLowerCase() === uname) taken = true;
                    } catch (e) {
                        console.error(" # Error parsing Session Data JSON", full, e);
                    }
                });
            };
            scan(directory);
            return !taken;
        }

        const rootDir = this.session_store_dir + this.path.sep + "accounts";
        const names = _wtvr_get_username_set(this.fs, this.path, rootDir);
        return !names.has(uname);
    }


    /**
     * Generates registration template using Nunjucks
     * @param {string} title HTML Page Title
     * @param {string} main_content Main center content
     * @param {string} form_buttons Form and buttons
     * @param {boolean} is_old_build True or false
     * @returns {string} HTML Page
     */
    getHTMLTemplate(title, main_content, form_buttons, is_old_build) {
        try {
            const template = this.wtvshared.getTemplate("wtv-register", "templates/NunjucksTemplate.js", true);
            if (this.fs.existsSync(template)) {
                const WTVRegisterTemplate = require(template);
                
                // Determine which template to use based on build type
                const template_name = is_old_build ? 'register_old_build.njk' : 'register_new_build.njk';
                
                const template_args = {
                    template_name: template_name,
                    title: title,
                    main_content: main_content,
                    form_buttons: form_buttons,
                    service_logo: this.minisrv_config.config.service_logo
                };
                
                const wtvt = new WTVRegisterTemplate(template_args);
                const data = wtvt.getTemplatePage();
                
                if (data) {
                    return data;
                }
            }
        } catch (error) {
            console.error('Error using Nunjucks template for registration:', error);
        }
        return '';
    }

}

module.exports = WTVRegister;
