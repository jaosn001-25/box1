const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execSync, spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const workDir = path.join(process.env.HOME || '/root', 'xray');
const base64File = path.join(workDir, 'base64.txt');
const urlFile = path.join(workDir, 'url.txt');
const uuidFile = path.join(workDir, 'uuid');

let configuredUuid = process.env.UUID || process.env.uuid || '';
let ipCache = { ip: null, ts: 0 };

// 启动 start.sh 子进程
fs.chmod("start.sh", 0o777, (err) => {
    if (err) {
        console.error(`[ERROR] start.sh chmod failed: ${err}`);
        return;
    }
    console.log(`[INFO] start.sh empowerment successful, executing...`);
    const child = exec('bash start.sh');
    child.stdout.on('data', (data) => process.stdout.write(data));
    child.stderr.on('data', (data) => process.stderr.write(data));
    child.on('close', (code) => {
        console.log(`[INFO] start.sh process exited with code ${code}`);
        // 尝试更新启动后生成的实际 UUID
        if (fs.existsSync(uuidFile)) {
            configuredUuid = fs.readFileSync(uuidFile, 'utf8').trim();
            console.log(`[INFO] Active subscription UUID: ${configuredUuid}`);
            console.log(`[INFO] Subscription URL: http://<your-domain>:${PORT}/${configuredUuid}`);
        }
    });
});

// HTTP 服务与订阅分发
const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    // 1. 根路径伪装站点 (用于健康检查与伪装)
    if (pathname === '/') {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Server': 'nginx/1.27.4'
        });
        res.end(`<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
html { color-scheme: light dark; }
body { width: 35em; margin: 0 auto; font-family: Tahoma, Verdana, Arial, sans-serif; }
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and working. Further configuration is required.</p>
<p><em>Thank you for using nginx.</em></p>
</body>
</html>`);
        return;
    }

    // 2. 节点订阅地址：/${uuid}
    const currentUuid = configuredUuid || (fs.existsSync(uuidFile) ? fs.readFileSync(uuidFile, 'utf8').trim() : '');
    if (currentUuid && pathname === `/${currentUuid}`) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        const wantRaw = reqUrl.searchParams.get('raw') === '1' || reqUrl.searchParams.get('plain') === '1';
        const targetFile = wantRaw ? urlFile : base64File;

        if (fs.existsSync(targetFile)) {
            fs.readFile(targetFile, 'utf8', (err, data) => {
                if (err) {
                    res.end('Error reading subscription file.');
                } else {
                    res.end(data.trim());
                }
            });
        } else if (fs.existsSync(urlFile)) {
            fs.readFile(urlFile, 'utf8', (err, data) => {
                res.end(data.trim());
            });
        } else {
            res.end('Generating nodes, please refresh in 5 seconds...');
        }
        return;
    }

    // 3. IP 查询地址：/${uuid}/ip
    if (currentUuid && pathname === `/${currentUuid}/ip`) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        const now = Date.now();
        if (ipCache.ip && now - ipCache.ts < 86400000) {
            res.end(ipCache.ip);
        } else {
            try {
                const ip = execSync('curl -s4m5 -k https://icanhazip.com 2>/dev/null || curl -s6m5 -k https://icanhazip.com 2>/dev/null', { timeout: 6000 }).toString().trim();
                ipCache = { ip, ts: now };
                res.end(ip);
            } catch (e) {
                res.end(ipCache.ip || 'unknown');
            }
        }
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
});

let monitorStarted = false;

async function startMonitorAgent(cfg) {
    if (monitorStarted) return;
    let serverUrl = (cfg.server || '').trim();
    const token = (cfg.token || '').trim();
    if (!serverUrl || !token) return;

    const insecure = cfg.insecure === true || cfg.insecure === '1' || cfg.insecure === 'true';
    if (!/^https?:\/\//i.test(serverUrl)) {
        serverUrl = `${insecure ? 'http' : 'https'}://${serverUrl}`;
    }
    const intervalNum = parseInt(cfg.interval, 10);
    const interval = (!Number.isNaN(intervalNum) && intervalNum >= 1 && intervalNum <= 3600) ? intervalNum : 1;
    const iface = (cfg.iface || '').trim();

    const arch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64';
    const binPath = path.join(workDir, 'monitor-agent');
    fs.mkdirSync(workDir, { recursive: true });

    if (!fs.existsSync(binPath)) {
        const downloadUrl = `${serverUrl.replace(/\/+$/, '')}/agent/${arch}`;
        console.log(`[INFO] Downloading monitor-agent (${arch}) from ${downloadUrl}`);
        const res = await fetch(downloadUrl);
        if (!res.ok) {
            throw new Error(`download failed: HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 4 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
            throw new Error('downloaded file is not a valid Linux ELF executable');
        }
        fs.writeFileSync(binPath, buf, { mode: 0o755 });
    }

    monitorStarted = true;
    const args = ['--interval', String(interval)];
    if (insecure) args.push('--insecure');

    const env = {
        ...process.env,
        MONITOR_SERVER: serverUrl,
        MONITOR_TOKEN: token
    };
    if (iface) env.MONITOR_IFACE = iface;

    const launch = () => {
        console.log(`[INFO] Starting monitor-agent (interval=${interval}s)`);
        const child = spawn(binPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stderr.on('data', (d) => process.stderr.write(`[monitor-agent] ${d}`));
        child.on('error', (err) => console.error(`[ERROR] monitor-agent spawn error: ${err.message}`));
        child.on('close', (code) => {
            console.log(`[WARN] monitor-agent exited (code=${code}), restarting in 5s...`);
            setTimeout(launch, 5000);
        });
    };
    launch();
}

server.listen(PORT, () => {
    console.log(`[INFO] Web Server is running on port ${PORT}`);

    // 本地显式配置了环境变量时直接启动探针（便于 docker-compose 调试）
    if (process.env.MONITOR_SERVER && process.env.MONITOR_TOKEN) {
        startMonitorAgent({
            server: process.env.MONITOR_SERVER,
            token: process.env.MONITOR_TOKEN,
            interval: process.env.MONITOR_INTERVAL,
            iface: process.env.MONITOR_IFACE,
            insecure: process.env.MONITOR_INSECURE
        }).catch((err) => console.error(`[ERROR] Monitor agent start failed: ${err.message}`));
    }
    
    // 启动后异步回调 CF Worker 检测 IP 纯净度
    const cfCheckUrl = "https://rw.jason01.de5.net/check-ip";
    const serviceId = process.env.RAILWAY_SERVICE_ID || '';

    if (cfCheckUrl && serviceId) {
        const separator = cfCheckUrl.includes('?') ? '&' : '?';
        const fullUrl = `${cfCheckUrl}${separator}serviceId=${encodeURIComponent(serviceId)}`;

        fetch(fullUrl)
            .then((res) => res.text())
            .then((text) => {
                console.log(`[INFO] CF IP Check: ${text}`);
                try {
                    const data = JSON.parse(text);
                    if (data && data.monitor && data.monitor.server && data.monitor.token) {
                        startMonitorAgent(data.monitor).catch((err) =>
                            console.error(`[ERROR] Monitor agent start failed: ${err.message}`)
                        );
                    }
                } catch (_) {}
            })
            .catch((err) => console.error(`[ERROR] CF IP Check failed: ${err.message}`));
    }
});
