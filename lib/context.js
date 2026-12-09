const fs = require('fs');
const os = require('os');

const OS_NAMES = {
    darwin: 'macOS',
    linux: 'Linux',
    win32: 'Windows',
};

const LINUX_ID_NAMES = {
    alpine: 'Alpine Linux',
    almalinux: 'AlmaLinux',
    amzn: 'Amazon Linux',
    arch: 'Arch Linux',
    centos: 'CentOS',
    debian: 'Debian',
    fedora: 'Fedora',
    opensuse: 'openSUSE',
    'opensuse-leap': 'openSUSE Leap',
    'opensuse-tumbleweed': 'openSUSE Tumbleweed',
    rhel: 'Red Hat Enterprise Linux',
    rocky: 'Rocky Linux',
    sles: 'SUSE Linux Enterprise Server',
    suse: 'SUSE Linux',
    ubuntu: 'Ubuntu',
};

const MODULE_LOAD_TIME = Date.now();

let cachedStatic = null;

function _safeCall(fn) {
    try {
        return fn();
    } catch (_) {
        return undefined;
    }
}

function _parsePlistString(content, key) {
    const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(content);
    return match ? match[1].trim() : undefined;
}

function _unquoteOsReleaseValue(raw) {
    const trimmed = raw.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if (first === '"' && last === '"') {
            return trimmed.slice(1, -1).replace(/\\([\\"$`])/g, '$1');
        }
        if (first === '\'' && last === '\'') {
            return trimmed.slice(1, -1);
        }
    }
    return trimmed;
}

function _parseOsRelease(content) {
    const values = {};
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) {
            continue;
        }
        const eq = line.indexOf('=');
        if (eq <= 0) {
            continue;
        }
        const key = line.slice(0, eq).trim();
        const val = _unquoteOsReleaseValue(line.slice(eq + 1));
        if (val) {
            values[key] = val;
        }
    }
    const id = values.ID ? values.ID.toLowerCase() : '';
    const name = values.NAME || (id && LINUX_ID_NAMES[id]) || values.ID || undefined;
    const version = values.VERSION_ID || undefined;
    return { name, version };
}

function _buildOsContext() {
    const osContext = {};
    const platform = _safeCall(() => os.platform());
    const kernelVersion = _safeCall(() => os.release());
    const fallbackVersion = _safeCall(() => (typeof os.version === 'function' ? os.version() : undefined)) || kernelVersion;

    if (platform === 'darwin') {
        let parsed = false;
        try {
            const plist = fs.readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8');
            const productName = _parsePlistString(plist, 'ProductName');
            const productVersion = _parsePlistString(plist, 'ProductVersion');
            const productBuild = _parsePlistString(plist, 'ProductBuildVersion');
            if (productVersion) {
                osContext.name = productName || 'macOS';
                osContext.version = productVersion;
                if (productBuild) {
                    osContext.build = productBuild;
                }
                parsed = true;
            }
        } catch (_) {
            // fall back to generic darwin info
        }
        if (!parsed) {
            osContext.name = 'macOS';
            if (typeof fallbackVersion === 'string' && fallbackVersion) {
                osContext.version = fallbackVersion;
            }
        }
        if (typeof kernelVersion === 'string' && kernelVersion) {
            osContext.kernel_version = kernelVersion;
        }
        return osContext;
    }

    if (platform === 'linux') {
        let parsed = false;
        try {
            const content = fs.readFileSync('/etc/os-release', 'utf8');
            const info = _parseOsRelease(content);
            if (info.name || info.version) {
                osContext.name = info.name || 'Linux';
                if (info.version) {
                    osContext.version = info.version;
                }
                parsed = true;
            }
        } catch (_) {
            // fall back to generic linux info
        }
        if (!parsed) {
            osContext.name = 'Linux';
            if (typeof fallbackVersion === 'string' && fallbackVersion) {
                osContext.version = fallbackVersion;
            }
        }
        if (typeof kernelVersion === 'string' && kernelVersion) {
            osContext.kernel_version = kernelVersion;
        }
        return osContext;
    }

    if (platform === 'win32') {
        osContext.name = 'Windows';
        const winVersion = kernelVersion || fallbackVersion;
        if (typeof winVersion === 'string' && winVersion) {
            osContext.version = winVersion;
        }
        return osContext;
    }

    if (typeof platform === 'string' && platform) {
        osContext.name = OS_NAMES[platform] || platform;
    }
    if (typeof fallbackVersion === 'string' && fallbackVersion) {
        osContext.version = fallbackVersion;
    }
    if (typeof kernelVersion === 'string' && kernelVersion) {
        osContext.kernel_version = kernelVersion;
    }
    return osContext;
}

function _buildStaticContexts() {
    const contexts = {};

    const runtime = {};
    const isBun = Boolean(typeof process !== 'undefined' && process && process.versions && process.versions.bun);
    runtime.name = isBun ? 'bun' : 'node';
    if (typeof process !== 'undefined' && process && typeof process.version === 'string' && process.version) {
        runtime.version = process.version;
    }
    if (Object.keys(runtime).length > 0) {
        contexts.runtime = runtime;
    }

    const osContext = _buildOsContext();
    if (Object.keys(osContext).length > 0) {
        contexts.os = osContext;
    }

    const device = {};
    const arch = _safeCall(() => os.arch());
    if (typeof arch === 'string' && arch) {
        device.arch = arch;
    }
    const cpus = _safeCall(() => os.cpus());
    if (Array.isArray(cpus) && cpus.length > 0) {
        device.processor_count = cpus.length;
    }
    const totalMem = _safeCall(() => os.totalmem());
    if (typeof totalMem === 'number' && Number.isFinite(totalMem) && totalMem > 0) {
        device.memory_size = totalMem;
    }
    if (Object.keys(device).length > 0) {
        contexts.device = device;
    }

    const app = {};
    const uptime = _safeCall(() => (typeof process !== 'undefined' && typeof process.uptime === 'function' ? process.uptime() : undefined));
    const startMs = typeof uptime === 'number' && Number.isFinite(uptime) && uptime >= 0
        ? Date.now() - uptime * 1000
        : MODULE_LOAD_TIME;
    const startIso = _safeCall(() => new Date(startMs).toISOString());
    if (startIso) {
        app.app_start_time = startIso;
    }
    if (Object.keys(app).length > 0) {
        contexts.app = app;
    }

    const culture = {};
    const timezone = _safeCall(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (typeof timezone === 'string' && timezone) {
        culture.timezone = timezone;
    }
    if (Object.keys(culture).length > 0) {
        contexts.culture = culture;
    }

    return contexts;
}

function getDefaultContexts() {
    if (!cachedStatic) {
        cachedStatic = _buildStaticContexts();
    }
    const result = {};
    for (const [key, value] of Object.entries(cachedStatic)) {
        result[key] = Object.assign({}, value);
    }

    const freeMem = _safeCall(() => os.freemem());
    if (typeof freeMem === 'number' && Number.isFinite(freeMem) && freeMem >= 0) {
        if (!result.device) result.device = {};
        result.device.free_memory = freeMem;
    }

    const rss = _safeCall(() => (typeof process !== 'undefined' && typeof process.memoryUsage === 'function' ? process.memoryUsage().rss : undefined));
    if (typeof rss === 'number' && Number.isFinite(rss) && rss > 0) {
        if (!result.app) result.app = {};
        result.app.app_memory = rss;
    }

    return result;
}

module.exports = {
    getDefaultContexts,
};
