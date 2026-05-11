import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import https from 'https';
import { spawnSync } from 'child_process';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';
const DEFAULT_RELEASE_REPO = 'zhouchangui/bgwndsvr';
const RELEASE_ASSET_NAME = 'ScreenPilot-macos-arm64.zip';

function parseBaseUrl(value) {
    const url = new URL(value || DEFAULT_BASE_URL);
    return {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        apiPrefix: '/api',
    };
}

export const CONFIG = {
    baseUrl: process.env.SCREENPILOT_BASE_URL || DEFAULT_BASE_URL,
    releaseRepo: process.env.SCREENPILOT_RELEASE_REPO || DEFAULT_RELEASE_REPO,
    timeout: 30000,
    logFile: path.resolve(process.cwd(), 'execution.log'),
};

function requestJson(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith('https:') ? https : http;
        const req = client.get(url, {
            headers: {
                'User-Agent': 'screen-pilot-skill',
                'Accept': 'application/vnd.github+json',
                ...headers,
            },
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString();
                if (res.statusCode >= 400) {
                    reject(new Error(`HTTP ${res.statusCode}: ${body}`));
                    return;
                }
                try {
                    resolve(JSON.parse(body));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on('error', reject);
        req.setTimeout(CONFIG.timeout, () => {
            req.destroy(new Error('Timeout'));
        });
    });
}

function downloadFile(url, destination) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(destination);
        const client = url.startsWith('https:') ? https : http;
        const req = client.get(url, { headers: { 'User-Agent': 'screen-pilot-skill' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                file.close();
                fs.rmSync(destination, { force: true });
                downloadFile(res.headers.location, destination).then(resolve, reject);
                return;
            }
            if (res.statusCode >= 400) {
                file.close();
                fs.rmSync(destination, { force: true });
                reject(new Error(`Download failed: HTTP ${res.statusCode}`));
                return;
            }
            res.pipe(file);
            file.on('finish', () => {
                file.close(resolve);
            });
        });
        req.on('error', (error) => {
            file.close();
            fs.rmSync(destination, { force: true });
            reject(error);
        });
        req.setTimeout(CONFIG.timeout, () => {
            req.destroy(new Error('Timeout'));
        });
    });
}

function tokenCandidates() {
    const home = os.homedir();
    return [
        path.join(home, 'Library/Application Support/ScreenPilot/token.conf'),
        path.join(home, 'Library/Application Support/com.ddm.screenpilot/token.conf'),
        path.join(home, '.screenpilot/token.conf'),
    ];
}

function readTokenFile() {
    for (const candidate of tokenCandidates()) {
        if (!fs.existsSync(candidate)) continue;
        const token = fs.readFileSync(candidate, 'utf8').trim();
        if (token) return token;
    }
    return null;
}

export function getAuthToken() {
    return process.env.SCREENPILOT_TOKEN || readTokenFile() || 'screenpilot-dev-token';
}

function defaultAppPaths() {
    const paths = [];
    if (process.env.SCREENPILOT_APP_PATH) {
        paths.push(process.env.SCREENPILOT_APP_PATH);
    }
    paths.push(
        path.join(os.homedir(), 'Applications/ScreenPilot.app'),
        '/Applications/ScreenPilot.app'
    );
    return paths;
}

function findInstalledApp() {
    return defaultAppPaths().find(appPath => fs.existsSync(appPath)) || null;
}

async function healthCheck() {
    const endpoint = new URL('/api/health', CONFIG.baseUrl).toString();
    try {
        await requestJson(endpoint, { Accept: 'application/json' });
        return true;
    } catch {
        return false;
    }
}

async function waitForHealth(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await healthCheck()) return true;
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
}

async function installLatestRelease() {
    if (process.platform !== 'darwin') {
        throw new Error('Automatic ScreenPilot installation currently supports macOS only.');
    }

    const release = await requestJson(`https://api.github.com/repos/${CONFIG.releaseRepo}/releases/latest`);
    const asset = release.assets?.find(item => item.name === RELEASE_ASSET_NAME);
    if (!asset?.browser_download_url) {
        throw new Error(`Release asset not found: ${RELEASE_ASSET_NAME}`);
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'screenpilot-install-'));
    const zipPath = path.join(tempRoot, RELEASE_ASSET_NAME);
    const extractDir = path.join(tempRoot, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });

    Logger.info(`Downloading ScreenPilot ${release.tag_name || ''}...`);
    await downloadFile(asset.browser_download_url, zipPath);

    const unzip = spawnSync('ditto', ['-x', '-k', zipPath, extractDir], { stdio: 'inherit' });
    if (unzip.status !== 0) {
        throw new Error('Failed to extract ScreenPilot release archive.');
    }

    const extractedApp = path.join(extractDir, 'ScreenPilot.app');
    if (!fs.existsSync(extractedApp)) {
        throw new Error('Downloaded archive does not contain ScreenPilot.app.');
    }

    const installDir = path.join(os.homedir(), 'Applications');
    const installPath = path.join(installDir, 'ScreenPilot.app');
    fs.mkdirSync(installDir, { recursive: true });
    fs.rmSync(installPath, { recursive: true, force: true });

    const copy = spawnSync('ditto', [extractedApp, installPath], { stdio: 'inherit' });
    if (copy.status !== 0) {
        throw new Error(`Failed to install ScreenPilot to ${installPath}`);
    }

    return installPath;
}

async function startApp(appPath) {
    if (!appPath) {
        appPath = await installLatestRelease();
    }

    Logger.info(`Starting ScreenPilot: ${appPath}`);
    const result = spawnSync('open', [appPath], { stdio: 'inherit' });
    if (result.status !== 0) {
        throw new Error(`Failed to start ScreenPilot from ${appPath}`);
    }

    if (!(await waitForHealth())) {
        throw new Error('ScreenPilot did not answer /api/health within 20 seconds. If this is the first launch, allow the app in macOS Privacy & Security, then retry.');
    }
}

export async function ensureScreenPilotAvailable() {
    if (await healthCheck()) return;

    let appPath = findInstalledApp();
    if (!appPath) {
        Logger.info('ScreenPilot is not installed. Installing latest macOS release...');
        appPath = await installLatestRelease();
    }

    await startApp(appPath);
}

export class Logger {
    static log(level, message) {
        const timestamp = new Date().toISOString();
        const logMsg = `[${timestamp}] [${level}] ${message}`;

        if (level === 'ERROR') console.error(`ERROR: ${message}`);
        else if (level === 'WARN') console.warn(`WARN: ${message}`);
        else console.log(message);

        try {
            fs.appendFileSync(CONFIG.logFile, logMsg + '\n');
        } catch {
            // Ignore logging failures.
        }
    }

    static info(msg) { this.log('INFO', msg); }
    static warn(msg) { this.log('WARN', msg); }
    static error(msg) { this.log('ERROR', msg); }
}

export class ScreenPilotClient {
    constructor() {
        this.base = parseBaseUrl(CONFIG.baseUrl);
    }

    async request(method, endpoint, data = null) {
        Logger.info(`API Request: ${method} ${endpoint}`);
        return new Promise((resolve, reject) => {
            const payload = data ? JSON.stringify(data) : null;
            const client = this.base.protocol === 'https:' ? https : http;
            const options = {
                hostname: this.base.hostname,
                port: this.base.port,
                path: this.base.apiPrefix + endpoint,
                method: method,
                headers: {
                    'Authorization': `Bearer ${getAuthToken()}`,
                    'Content-Type': 'application/json',
                },
                timeout: CONFIG.timeout,
            };

            if (payload) options.headers['Content-Length'] = Buffer.byteLength(payload);

            const req = client.request(options, (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const body = Buffer.concat(chunks).toString();
                    if (res.statusCode >= 400) {
                        Logger.error(`API Error ${res.statusCode} ${endpoint} - ${body}`);
                        try {
                            const err = JSON.parse(body);
                            reject(new Error(err.error?.message || `HTTP ${res.statusCode}`));
                        } catch {
                            reject(new Error(`HTTP ${res.statusCode}: ${body}`));
                        }
                        return;
                    }
                    if (!body) return resolve(null);
                    try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
                });
            });
            req.on('error', e => reject(e));
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
            if (payload) req.write(payload);
            req.end();
        });
    }

    async listWindows() {
        const data = await this.request('GET', '/windows');
        return data.windows || [];
    }

    async lockWindow(windowId) {
        await this.request('POST', '/windows/lock', { windowId });
    }

    async observeWindow(windowId, annotate = true) {
        return this.request('POST', '/v2/observe', { windowId, annotate });
    }

    async execute(windowId, instructions) {
        await this.request('POST', '/v2/execute', { windowId, instructions });
    }
}
