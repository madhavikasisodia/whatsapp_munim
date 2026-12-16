#!/usr/bin/env node
/**
 * MunimAI All-in-One Bootstrapper & Launcher
 *
 * - Downloads MunimAI from GitHub (https://github.com/TheCodeKage/MunimAI)
 * - Finds Python (>=3.13) and uv, downloading & installing either if missing
 * - Syncs MunimAI workspace dependencies via uv
 * - Configures MunimAI for local Ollama (`qwen2.5:7b`) + `faster-whisper`
 *   OR, when `--gemini-key=<api-key>` is supplied, skips Ollama/`qwen2.5:7b`
 *   and configures MunimAI to use the Google Gemini API with that key instead
 * - Searches for Ollama, `qwen2.5:7b`, and the `faster-whisper` STT model,
 *   downloading any missing binaries/models with verbose terminal progress & speed
 * - Launches MunimAI (`uv run munim-api`) once setup & downloads are complete
 *
 * Usage:
 *   npm run start
 *   npm run start -- --gemini-key=YOUR_API_KEY
 *   npm run start --gemini-key=YOUR_API_KEY
 *   node launcher.js --help
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const REPO_URL = "https://github.com/TheCodeKage/MunimAI";
const REPO_GIT_URL = "https://github.com/TheCodeKage/MunimAI.git";
const REPO_API_URL = "https://api.github.com/repos/TheCodeKage/MunimAI";

const DEFAULT_OLLAMA_MODEL = "qwen2.5:7b";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_WHISPER_MODEL = "small";
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 13;

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";
const IS_TTY = Boolean(process.stdout.isTTY);
const USE_COLOR = IS_TTY && !process.env.NO_COLOR;

const ANSI = {
    reset: USE_COLOR ? "\x1b[0m" : "",
    bold: USE_COLOR ? "\x1b[1m" : "",
    dim: USE_COLOR ? "\x1b[2m" : "",
    red: USE_COLOR ? "\x1b[31m" : "",
    green: USE_COLOR ? "\x1b[32m" : "",
    yellow: USE_COLOR ? "\x1b[33m" : "",
    blue: USE_COLOR ? "\x1b[34m" : "",
    magenta: USE_COLOR ? "\x1b[35m" : "",
    cyan: USE_COLOR ? "\x1b[36m" : "",
};

const TOTAL_STEPS = 7;

// ---------------------------------------------------------------------------
// Logging & Formatting Helpers
// ---------------------------------------------------------------------------

function timestamp() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
}

function logInfo(msg) {
    console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.cyan}[INFO]${ANSI.reset}  ${msg}`);
}

function logOk(msg) {
    console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.green}[OK]${ANSI.reset}    ${msg}`);
}

function logWarn(msg) {
    console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.yellow}[WARN]${ANSI.reset}  ${msg}`);
}

function logSkip(msg) {
    console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.magenta}[SKIP]${ANSI.reset}  ${msg}`);
}

function logError(msg) {
    console.error(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.red}[ERROR]${ANSI.reset} ${msg}`);
}

function logStep(stepNum, title) {
    const bar = "─".repeat(66);
    console.log("");
    console.log(`${ANSI.blue}${bar}${ANSI.reset}`);
    console.log(
        `${ANSI.bold}${ANSI.blue}[Step ${stepNum}/${TOTAL_STEPS}]${ANSI.reset} ${ANSI.bold}${title}${ANSI.reset}`
    );
    console.log(`${ANSI.blue}${bar}${ANSI.reset}`);
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
    }
    const decimals = idx === 0 ? 0 : idx === 1 ? 1 : 2;
    return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "--";
    const rounded = Math.ceil(seconds);
    const h = Math.floor(rounded / 3600);
    const m = Math.floor((rounded % 3600) / 60);
    const s = rounded % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
    if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
    return `${s}s`;
}

export function maskSecret(secret) {
    if (!secret) return "";
    if (secret.length <= 8) return "*".repeat(secret.length);
    return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function normalizeOllamaModel(model) {
    // Collapse accidental spaces around the tag colon (e.g. "qwen2.5: 7b" -> "qwen2.5:7b")
    return String(model || DEFAULT_OLLAMA_MODEL)
        .trim()
        .replace(/\s*:\s*/g, ":");
}

// ---------------------------------------------------------------------------
// Real-Time Verbose Progress & Speed Tracker
// ---------------------------------------------------------------------------

export class ProgressTracker {
    constructor(label, totalBytes = 0, stream = process.stdout) {
        this.label = label;
        this.totalBytes = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
        this.downloadedBytes = 0;
        this.startTime = Date.now();
        this.lastRenderTime = 0;
        this.samples = [{ time: this.startTime, bytes: 0 }];
        this.spinnerIdx = 0;
        this.stream = stream;
        this.finished = false;
    }

    setTotal(totalBytes) {
        if (Number.isFinite(totalBytes) && totalBytes > 0) {
            this.totalBytes = totalBytes;
        }
    }

    add(deltaBytes) {
        this.update(this.downloadedBytes + deltaBytes);
    }

    update(downloadedBytes, totalBytes = null) {
        if (this.finished) return;
        if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
            this.totalBytes = totalBytes;
        }
        const now = Date.now();
        this.downloadedBytes = Math.max(0, downloadedBytes);
        this.samples.push({ time: now, bytes: this.downloadedBytes });

        // Maintain a 2-second rolling window for smooth instantaneous speed
        const cutoff = now - 2000;
        while (this.samples.length > 2 && this.samples[0].time < cutoff) {
            this.samples.shift();
        }

        const minInterval = IS_TTY ? 80 : 500;
        if (now - this.lastRenderTime >= minInterval) {
            this.render(now);
        }
    }

    getSpeedBytesPerSec(now = Date.now()) {
        if (this.samples.length >= 2) {
            const oldest = this.samples[0];
            const latest = this.samples[this.samples.length - 1];
            const dt = (latest.time - oldest.time) / 1000;
            const db = latest.bytes - oldest.bytes;
            if (dt > 0.05 && db >= 0) {
                return db / dt;
            }
        }
        const elapsed = (now - this.startTime) / 1000;
        return elapsed > 0 ? this.downloadedBytes / elapsed : 0;
    }

    formatLine(now = Date.now()) {
        const speed = this.getSpeedBytesPerSec(now);
        const speedStr = `${formatBytes(speed)}/s`;
        const shortLabel =
            this.label.length > 32 ? `${this.label.slice(0, 29)}...` : this.label.padEnd(32, " ");

        if (this.totalBytes > 0) {
            const ratio = Math.min(1, this.downloadedBytes / this.totalBytes);
            const pct = (ratio * 100).toFixed(1).padStart(5, " ");
            const barWidth = 24;
            const filled = Math.round(ratio * barWidth);
            const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
            const remaining = Math.max(0, this.totalBytes - this.downloadedBytes);
            const eta = speed > 0 ? formatDuration(remaining / speed) : "--";
            return `  ${ANSI.cyan}↓${ANSI.reset} ${shortLabel} [${ANSI.green}${bar}${ANSI.reset}] ${pct}% | ${formatBytes(this.downloadedBytes)} / ${formatBytes(this.totalBytes)} | ${ANSI.yellow}${speedStr}${ANSI.reset} | ETA ${eta}`;
        }

        const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        const frame = frames[this.spinnerIdx % frames.length];
        this.spinnerIdx += 1;
        const elapsed = formatDuration((now - this.startTime) / 1000);
        return `  ${ANSI.cyan}${frame}${ANSI.reset} ${shortLabel} ${formatBytes(this.downloadedBytes)} downloaded | ${ANSI.yellow}${speedStr}${ANSI.reset} | elapsed ${elapsed}`;
    }

    render(now = Date.now()) {
        this.lastRenderTime = now;
        const line = this.formatLine(now);
        if (IS_TTY) {
            this.stream.write(`\r${line}\x1b[K`);
        } else {
            this.stream.write(`${line}\n`);
        }
    }

    finish(extraNote = "") {
        if (this.finished) return;
        this.finished = true;
        const now = Date.now();
        if (this.totalBytes > 0 && this.downloadedBytes < this.totalBytes) {
            this.downloadedBytes = this.totalBytes;
        }
        const elapsedSec = Math.max(0.001, (now - this.startTime) / 1000);
        const avgSpeed = `${formatBytes(this.downloadedBytes / elapsedSec)}/s`;
        const sizeText = formatBytes(this.totalBytes || this.downloadedBytes);
        const suffix = extraNote ? ` (${extraNote})` : "";
        const line = `  ${ANSI.green}✓${ANSI.reset} ${this.label} — ${sizeText} in ${formatDuration(elapsedSec)} (avg ${avgSpeed})${suffix}`;
        if (IS_TTY) {
            this.stream.write(`\r${line}\x1b[K\n`);
        } else {
            this.stream.write(`${line}\n`);
        }
    }
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing (supports both `npm run start -- --flag` and `npm run start --flag`)
// ---------------------------------------------------------------------------

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
    const options = {
        geminiKey: null,
        geminiModel: DEFAULT_GEMINI_MODEL,
        ollamaModel: DEFAULT_OLLAMA_MODEL,
        whisperModel: null,
        installDir: null,
        forceDownload: false,
        setupOnly: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "-h" || arg === "--help") {
            options.help = true;
        } else if (arg === "--setup-only") {
            options.setupOnly = true;
        } else if (arg === "--force-download") {
            options.forceDownload = true;
        } else if (arg.startsWith("--gemini-key=")) {
            options.geminiKey = arg.slice("--gemini-key=".length).trim();
        } else if (arg === "--gemini-key") {
            const next = argv[i + 1];
            if (!next || next.startsWith("--")) {
                throw new Error("--gemini-key requires an API key value (e.g. --gemini-key=YOUR_API_KEY).");
            }
            options.geminiKey = next.trim();
            i += 1;
        } else if (arg.startsWith("--gemini-model=")) {
            options.geminiModel = arg.slice("--gemini-model=".length).trim();
        } else if (arg === "--gemini-model") {
            options.geminiModel = (argv[++i] || "").trim();
        } else if (arg.startsWith("--ollama-model=")) {
            options.ollamaModel = normalizeOllamaModel(arg.slice("--ollama-model=".length));
        } else if (arg === "--ollama-model") {
            options.ollamaModel = normalizeOllamaModel(argv[++i]);
        } else if (arg.startsWith("--whisper-model=")) {
            options.whisperModel = arg.slice("--whisper-model=".length).trim();
        } else if (arg === "--whisper-model") {
            options.whisperModel = (argv[++i] || "").trim();
        } else if (arg.startsWith("--dir=")) {
            options.installDir = arg.slice("--dir=".length).trim();
        } else if (arg === "--dir") {
            options.installDir = (argv[++i] || "").trim();
        }
    }

    // Fallback to npm_config_* when the user runs `npm run start --gemini-key=...` without `--`
    if (options.geminiKey === null && env.npm_config_gemini_key !== undefined) {
        const val = String(env.npm_config_gemini_key).trim();
        if (val === "" || val === "true") {
            throw new Error(
                "--gemini-key requires an API key value (e.g. npm run start -- --gemini-key=YOUR_API_KEY)."
            );
        }
        options.geminiKey = val;
    }
    if (!options.installDir && env.npm_config_dir && env.npm_config_dir !== "true") {
        options.installDir = String(env.npm_config_dir).trim();
    }
    if (
        options.geminiModel === DEFAULT_GEMINI_MODEL &&
        env.npm_config_gemini_model &&
        env.npm_config_gemini_model !== "true"
    ) {
        options.geminiModel = String(env.npm_config_gemini_model).trim();
    }
    if (
        options.ollamaModel === DEFAULT_OLLAMA_MODEL &&
        env.npm_config_ollama_model &&
        env.npm_config_ollama_model !== "true"
    ) {
        options.ollamaModel = normalizeOllamaModel(env.npm_config_ollama_model);
    }
    if (
        !options.whisperModel &&
        env.npm_config_whisper_model &&
        env.npm_config_whisper_model !== "true"
    ) {
        options.whisperModel = String(env.npm_config_whisper_model).trim();
    }
    if (!options.setupOnly && env.npm_config_setup_only === "true") {
        options.setupOnly = true;
    }
    if (!options.forceDownload && env.npm_config_force_download === "true") {
        options.forceDownload = true;
    }

    if (options.geminiKey !== null && options.geminiKey.length === 0) {
        throw new Error("--gemini-key cannot be empty. Provide a valid Google Gemini API key.");
    }

    return options;
}

function printHelp() {
    console.log(`
${ANSI.bold}MunimAI Launcher${ANSI.reset}
Downloads MunimAI, installs Python/uv/Ollama & required models with live progress,
writes configuration, and starts MunimAI.

${ANSI.bold}Usage:${ANSI.reset}
  npm run start
  npm run start -- --gemini-key=YOUR_API_KEY
  npm run start --gemini-key=YOUR_API_KEY
  node launcher.js [options]

${ANSI.bold}Options:${ANSI.reset}
  --gemini-key=<key>       Skip Ollama & qwen2.5:7b; configure & run MunimAI with Google Gemini API
  --gemini-model=<model>   Gemini model to write to config/agent.toml (default: ${DEFAULT_GEMINI_MODEL})
  --ollama-model=<model>   Ollama model to configure & pull (default: ${DEFAULT_OLLAMA_MODEL})
  --whisper-model=<size>   Faster-Whisper model size (default: from config/stt.toml or '${DEFAULT_WHISPER_MODEL}')
  --dir=<path>             Target directory for MunimAI (default: current dir if repo, else ./MunimAI)
  --force-download         Re-download MunimAI from GitHub into --dir even if files exist
  --setup-only             Complete all downloads and config edits without launching the server
  -h, --help               Show this help message
`);
}

// ---------------------------------------------------------------------------
// Process & Filesystem Utilities
// ---------------------------------------------------------------------------

function prependPathDir(dir) {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const sep = IS_WIN ? ";" : ":";
    const current = (process.env.PATH || "").split(sep).filter(Boolean);
    const exists = current.some((entry) =>
        IS_WIN ? entry.toLowerCase() === resolved.toLowerCase() : entry === resolved
    );
    if (!exists) {
        process.env.PATH = [resolved, ...current].join(sep);
    }
}

function fileExists(filePath) {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function dirExists(dirPath) {
    try {
        return fs.statSync(dirPath).isDirectory();
    } catch {
        return false;
    }
}

function runCapture(command, args, opts = {}) {
    const result = spawnSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...opts,
    });
    return {
        status: result.status,
        stdout: (result.stdout || "").trim(),
        stderr: (result.stderr || "").trim(),
        error: result.error || null,
    };
}

function runStreaming(command, args, opts = {}) {
    return new Promise((resolve, reject) => {
        logInfo(`Running: ${command} ${args.join(" ")}`);
        const child = spawn(command, args, {
            stdio: "inherit",
            windowsHide: false,
            ...opts,
        });
        child.on("error", reject);
        child.on("close", (code, signal) => {
            if (code === 0) {
                resolve({ code, signal });
            } else {
                reject(
                    new Error(
                        `Command failed (${command} ${args.join(" ")}): exit code ${code ?? signal}`
                    )
                );
            }
        });
    });
}

function whichExecutable(name) {
    const cmd = IS_WIN ? "where" : "which";
    const res = runCapture(cmd, [name]);
    if (res.status === 0 && res.stdout) {
        const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (first && fileExists(first)) return first;
    }
    return null;
}

async function findFileRecursive(rootDir, targetNames) {
    const wanted = new Set(targetNames.map((n) => (IS_WIN ? n.toLowerCase() : n)));
    const queue = [rootDir];
    while (queue.length > 0) {
        const current = queue.shift();
        let entries;
        try {
            entries = await fsp.readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            const cmp = IS_WIN ? entry.name.toLowerCase() : entry.name;
            if (entry.isFile() && wanted.has(cmp)) {
                return fullPath;
            }
            if (entry.isDirectory()) {
                queue.push(fullPath);
            }
        }
    }
    return null;
}

async function downloadFile(url, destPath, label) {
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.download.${Date.now()}`;

    logInfo(`Downloading ${label}`);
    logInfo(`  URL: ${url}`);

    const response = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": "MunimAI-Launcher/1.0" },
    });

    if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText} while downloading ${url}`);
    }

    const contentLengthHeader = response.headers.get("content-length");
    const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
    const tracker = new ProgressTracker(label, totalBytes);
    const outStream = fs.createWriteStream(tmpPath);

    try {
        for await (const chunk of response.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!outStream.write(buf)) {
                await new Promise((resolve, reject) => {
                    outStream.once("drain", resolve);
                    outStream.once("error", reject);
                });
            }
            tracker.add(buf.length);
        }

        await new Promise((resolve, reject) => {
            outStream.end(() => resolve());
            outStream.once("error", reject);
        });

        await fsp.rename(tmpPath, destPath);
        tracker.finish();
        return destPath;
    } catch (err) {
        outStream.destroy();
        await fsp.rm(tmpPath, { force: true }).catch(() => { });
        throw err;
    }
}

async function extractZip(zipPath, destDir) {
    await fsp.mkdir(destDir, { recursive: true });
    if (IS_WIN) {
        const escapedZip = zipPath.replace(/'/g, "''");
        const escapedDest = destDir.replace(/'/g, "''");
        await runStreaming("powershell.exe", [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
        ]);
        return;
    }

    if (whichExecutable("unzip")) {
        await runStreaming("unzip", ["-qo", zipPath, "-d", destDir]);
    } else if (whichExecutable("tar")) {
        await runStreaming("tar", ["-xf", zipPath, "-C", destDir]);
    } else if (whichExecutable("python3")) {
        await runStreaming("python3", ["-m", "zipfile", "-e", zipPath, destDir]);
    } else {
        throw new Error("No zip extraction utility found (unzip, tar, or python3).");
    }
}

async function extractTarGz(archivePath, destDir) {
    await fsp.mkdir(destDir, { recursive: true });
    await runStreaming("tar", ["-xzf", archivePath, "-C", destDir]);
}

// ---------------------------------------------------------------------------
// TOML & .env Configuration Helpers
// ---------------------------------------------------------------------------

function escapeTomlString(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatTomlValue(value) {
    if (typeof value === "boolean" || typeof value === "number") {
        return String(value);
    }
    return `"${escapeTomlString(value)}"`;
}

/**
 * Update or insert key=value entries inside a specific TOML `[section]`
 * while preserving comments, formatting, line endings, and unrelated sections.
 */
export function upsertTomlSectionKeys(content, sectionName, updates) {
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const remaining = new Map(Object.entries(updates));

    let inTargetSection = false;
    let foundTargetSection = false;
    let lastContentIdxInTarget = -1;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
        if (headerMatch) {
            if (inTargetSection && remaining.size > 0) {
                const toInsert = [...remaining.entries()].map(
                    ([k, v]) => `${k} = ${formatTomlValue(v)}`
                );
                lines.splice(lastContentIdxInTarget + 1, 0, ...toInsert);
                i += toInsert.length;
                remaining.clear();
            }
            inTargetSection = headerMatch[1].trim() === sectionName;
            if (inTargetSection) {
                foundTargetSection = true;
                lastContentIdxInTarget = i;
            }
            continue;
        }

        if (inTargetSection) {
            if (line.trim() !== "") {
                lastContentIdxInTarget = i;
            }
            for (const [key, value] of remaining.entries()) {
                const keyRe = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s*=\\s*)(.*)$`);
                const match = line.match(keyRe);
                if (match) {
                    lines[i] = `${match[1]}${key} = ${formatTomlValue(value)}`;
                    remaining.delete(key);
                    break;
                }
            }
        }
    }

    if (foundTargetSection && remaining.size > 0) {
        const toInsert = [...remaining.entries()].map(
            ([k, v]) => `${k} = ${formatTomlValue(v)}`
        );
        lines.splice(lastContentIdxInTarget + 1, 0, ...toInsert);
        remaining.clear();
    } else if (!foundTargetSection && remaining.size > 0) {
        if (lines.length > 0 && lines[lines.length - 1].trim() !== "") {
            lines.push("");
        }
        lines.push(`[${sectionName}]`);
        for (const [k, v] of remaining.entries()) {
            lines.push(`${k} = ${formatTomlValue(v)}`);
        }
    }

    let output = lines.join(eol);
    if (!output.endsWith(eol)) output += eol;
    return output;
}

export function readTomlSectionKey(content, sectionName, key) {
    const lines = content.split(/\r?\n/);
    let inTargetSection = false;
    const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(.+)$`);

    for (const line of lines) {
        const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
        if (headerMatch) {
            inTargetSection = headerMatch[1].trim() === sectionName;
            continue;
        }
        if (!inTargetSection) continue;
        const match = line.match(keyRe);
        if (!match) continue;
        let raw = match[1].trim();
        // Strip inline comment outside quotes
        if (raw.startsWith('"')) {
            const endQuote = raw.indexOf('"', 1);
            return endQuote > 0 ? raw.slice(1, endQuote) : raw.slice(1);
        }
        if (raw.startsWith("'")) {
            const endQuote = raw.indexOf("'", 1);
            return endQuote > 0 ? raw.slice(1, endQuote) : raw.slice(1);
        }
        raw = raw.replace(/\s+#.*$/, "").trim();
        return raw;
    }
    return null;
}

export function upsertEnvVars(content, updates) {
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.length > 0 ? content.split(/\r?\n/) : [];
    const remaining = new Map(Object.entries(updates));

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.trim().startsWith("#")) continue;
        for (const [key, value] of remaining.entries()) {
            const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
            if (re.test(line)) {
                lines[i] = `${key}=${value}`;
                remaining.delete(key);
                break;
            }
        }
    }

    for (const [key, value] of remaining.entries()) {
        lines.push(`${key}=${value}`);
    }

    let output = lines.join(eol);
    if (!output.endsWith(eol)) output += eol;
    return output;
}

export function readEnvVarFromContent(content, key) {
    const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=(.*)$`);
    for (const line of content.split(/\r?\n/)) {
        if (line.trim().startsWith("#")) continue;
        const m = line.match(re);
        if (m) {
            const val = m[1].trim().replace(/^["']|["']$/g, "");
            if (val) return val;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Step 1: Download / Locate MunimAI from GitHub
// ---------------------------------------------------------------------------

export function isMunimAiDir(dir) {
    if (!dirExists(dir)) return false;
    const pyproject = path.join(dir, "pyproject.toml");
    const agentToml = path.join(dir, "config", "agent.toml");
    const apiPyproject = path.join(dir, "api", "pyproject.toml");
    if (!fileExists(pyproject) || !fileExists(agentToml) || !fileExists(apiPyproject)) {
        return false;
    }
    try {
        const text = fs.readFileSync(pyproject, "utf8");
        return /name\s*=\s*"munimAI"/i.test(text);
    } catch {
        return false;
    }
}

async function resolveDefaultBranch() {
    try {
        const res = await fetch(REPO_API_URL, {
            headers: {
                "User-Agent": "MunimAI-Launcher/1.0",
                Accept: "application/vnd.github+json",
            },
        });
        if (res.ok) {
            const data = await res.json();
            if (data && typeof data.default_branch === "string" && data.default_branch.trim()) {
                return data.default_branch.trim();
            }
        }
    } catch {
        // Fall back silently to "main"
    }
    return "main";
}

async function downloadMunimAiViaArchive(targetDir) {
    const branch = await resolveDefaultBranch();
    const candidates = Array.from(new Set([branch, "main", "master"]));
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-repo-"));
    const zipPath = path.join(tempRoot, "MunimAI.zip");
    const extractDir = path.join(tempRoot, "extracted");

    try {
        let downloaded = false;
        let lastError = null;
        for (const candidateBranch of candidates) {
            const archiveUrl = `${REPO_URL}/archive/refs/heads/${candidateBranch}.zip`;
            try {
                await downloadFile(archiveUrl, zipPath, `MunimAI (${candidateBranch}.zip)`);
                downloaded = true;
                break;
            } catch (err) {
                lastError = err;
                logWarn(`Could not download branch '${candidateBranch}': ${err.message}`);
            }
        }
        if (!downloaded) {
            throw lastError || new Error(`Failed to download MunimAI archive from ${REPO_URL}`);
        }

        logInfo(`Extracting MunimAI archive to ${targetDir}...`);
        await extractZip(zipPath, extractDir);

        const topEntries = await fsp.readdir(extractDir, { withFileTypes: true });
        const repoFolder =
            topEntries.find((e) => e.isDirectory()) ? path.join(extractDir, topEntries.find((e) => e.isDirectory()).name) : extractDir;

        await fsp.mkdir(path.dirname(targetDir), { recursive: true });
        if (dirExists(targetDir)) {
            await fsp.rm(targetDir, { recursive: true, force: true });
        }
        await fsp.cp(repoFolder, targetDir, { recursive: true });
        logOk(`MunimAI downloaded and extracted to ${targetDir}`);
    } finally {
        await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => { });
    }
}

async function ensureMunimAiRepo(options) {
    logStep(1, `Locate or Download MunimAI (${REPO_URL})`);

    const cwd = process.cwd();
    let targetDir;
    if (options.installDir) {
        targetDir = path.resolve(cwd, options.installDir);
    } else if (!options.forceDownload && isMunimAiDir(cwd)) {
        targetDir = cwd;
    } else {
        targetDir = path.resolve(cwd, "MunimAI");
    }

    if (!options.forceDownload && isMunimAiDir(targetDir)) {
        logOk(`Found existing MunimAI repository at: ${targetDir}`);
        if (targetDir === cwd) {
            logInfo("Running from inside the MunimAI repo (pass --dir=<path> to clone elsewhere).");
        }
        return targetDir;
    }

    if (options.forceDownload && targetDir === cwd) {
        throw new Error(
            "Refusing --force-download directly over current working directory. Pass --dir=<path>."
        );
    }

    if (dirExists(targetDir)) {
        if (options.forceDownload) {
            logWarn(`Removing existing directory due to --force-download: ${targetDir}`);
            await fsp.rm(targetDir, { recursive: true, force: true });
        } else {
            const entries = await fsp.readdir(targetDir);
            if (entries.length > 0) {
                throw new Error(
                    `Target directory '${targetDir}' already exists and is not a MunimAI repo. ` +
                    `Choose another directory with --dir=<path> or pass --force-download.`
                );
            }
        }
    }

    const gitBin = whichExecutable("git");
    if (gitBin) {
        logInfo(`Found git at ${gitBin}; cloning ${REPO_GIT_URL} with live progress...`);
        try {
            await runStreaming(gitBin, ["clone", "--progress", REPO_GIT_URL, targetDir]);
            if (isMunimAiDir(targetDir)) {
                logOk(`Cloned MunimAI repository to: ${targetDir}`);
                return targetDir;
            }
        } catch (err) {
            logWarn(`git clone failed (${err.message}); falling back to direct GitHub ZIP download...`);
            await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => { });
        }
    } else {
        logInfo("git not found on PATH; downloading MunimAI directly from GitHub via HTTPS...");
    }

    await downloadMunimAiViaArchive(targetDir);

    if (!isMunimAiDir(targetDir)) {
        throw new Error(`Downloaded directory '${targetDir}' does not appear to be a valid MunimAI repo.`);
    }
    return targetDir;
}

// ---------------------------------------------------------------------------
// Step 2: Find or Download uv
// ---------------------------------------------------------------------------

function findUvBinary() {
    const onPath = whichExecutable("uv");
    if (onPath) return onPath;

    const home = os.homedir();
    const candidates = IS_WIN
        ? [
            path.join(home, ".local", "bin", "uv.exe"),
            path.join(home, ".cargo", "bin", "uv.exe"),
            path.join(process.env.LOCALAPPDATA || "", "uv", "uv.exe"),
            path.join(process.env.LOCALAPPDATA || "", "Programs", "uv", "uv.exe"),
        ]
        : [
            path.join(home, ".local", "bin", "uv"),
            path.join(home, ".cargo", "bin", "uv"),
            "/usr/local/bin/uv",
            "/opt/homebrew/bin/uv",
        ];

    for (const candidate of candidates) {
        if (candidate && fileExists(candidate)) {
            return candidate;
        }
    }
    return null;
}

function getUvReleaseAsset() {
    const arch = process.arch;
    if (IS_WIN) {
        if (arch === "x64") return { asset: "uv-x86_64-pc-windows-msvc.zip", type: "zip" };
        if (arch === "arm64") return { asset: "uv-aarch64-pc-windows-msvc.zip", type: "zip" };
        if (arch === "ia32") return { asset: "uv-i686-pc-windows-msvc.zip", type: "zip" };
    } else if (IS_MAC) {
        if (arch === "arm64") return { asset: "uv-aarch64-apple-darwin.tar.gz", type: "tgz" };
        if (arch === "x64") return { asset: "uv-x86_64-apple-darwin.tar.gz", type: "tgz" };
    } else if (IS_LINUX) {
        if (arch === "x64") return { asset: "uv-x86_64-unknown-linux-gnu.tar.gz", type: "tgz" };
        if (arch === "arm64") return { asset: "uv-aarch64-unknown-linux-gnu.tar.gz", type: "tgz" };
    }
    return null;
}

async function ensureUv() {
    logStep(2, "Find or Download uv");

    let uvBin = findUvBinary();
    if (uvBin) {
        prependPathDir(path.dirname(uvBin));
        const ver = runCapture(uvBin, ["--version"]);
        if (ver.status === 0) {
            logOk(`Found uv: ${ver.stdout} (${uvBin})`);
            return uvBin;
        }
    }

    logWarn("uv was not found on this machine. Downloading uv...");
    const installBinDir = path.join(os.homedir(), ".local", "bin");
    await fsp.mkdir(installBinDir, { recursive: true });

    const release = getUvReleaseAsset();
    if (release) {
        const url = `https://github.com/astral-sh/uv/releases/latest/download/${release.asset}`;
        const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-uv-"));
        const archivePath = path.join(tempRoot, release.asset);
        const extractDir = path.join(tempRoot, "extracted");

        try {
            await downloadFile(url, archivePath, `uv (${release.asset})`);
            logInfo(`Extracting ${release.asset}...`);
            if (release.type === "zip") {
                await extractZip(archivePath, extractDir);
            } else {
                await extractTarGz(archivePath, extractDir);
            }

            const exeName = IS_WIN ? "uv.exe" : "uv";
            const uvxName = IS_WIN ? "uvx.exe" : "uvx";
            const extractedUv = await findFileRecursive(extractDir, [exeName]);
            if (!extractedUv) {
                throw new Error(`Could not locate ${exeName} inside extracted archive.`);
            }

            const destUv = path.join(installBinDir, exeName);
            await fsp.copyFile(extractedUv, destUv);
            if (!IS_WIN) await fsp.chmod(destUv, 0o755);

            const extractedUvx = await findFileRecursive(extractDir, [uvxName]);
            if (extractedUvx) {
                const destUvx = path.join(installBinDir, uvxName);
                await fsp.copyFile(extractedUvx, destUvx);
                if (!IS_WIN) await fsp.chmod(destUvx, 0o755);
            }

            prependPathDir(installBinDir);
            uvBin = destUv;
        } catch (err) {
            logWarn(`Direct uv download failed (${err.message}); falling back to official installer...`);
        } finally {
            await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => { });
        }
    }

    if (!uvBin || !fileExists(uvBin)) {
        if (IS_WIN) {
            await runStreaming("powershell.exe", [
                "-NoProfile",
                "-ExecutionPolicy",
                "ByPass",
                "-Command",
                "irm https://astral.sh/uv/install.ps1 | iex",
            ]);
        } else {
            await runStreaming("sh", ["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"]);
        }
        uvBin = findUvBinary();
    }

    if (!uvBin) {
        throw new Error("Failed to install uv. Please install uv manually from https://docs.astral.sh/uv/");
    }

    prependPathDir(path.dirname(uvBin));
    const ver = runCapture(uvBin, ["--version"]);
    logOk(`uv ready: ${ver.stdout || "installed"} (${uvBin})`);
    return uvBin;
}

// ---------------------------------------------------------------------------
// Step 3: Find or Download Python (>= 3.13)
// ---------------------------------------------------------------------------

function parsePythonVersion(text) {
    const match = String(text || "").match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
    if (!match) return null;
    return {
        major: Number.parseInt(match[1], 10),
        minor: Number.parseInt(match[2], 10),
        patch: Number.parseInt(match[3], 10),
        raw: `${match[1]}.${match[2]}.${match[3]}`,
    };
}

function isSupportedPython(ver) {
    if (!ver) return false;
    return (
        ver.major > MIN_PYTHON_MAJOR ||
        (ver.major === MIN_PYTHON_MAJOR && ver.minor >= MIN_PYTHON_MINOR)
    );
}

function findInstalledPython(uvBin) {
    // 1. Check uv's discovery (checks both system and uv-managed Pythons without downloading)
    const uvFind = runCapture(uvBin, [
        "python",
        "find",
        "--no-python-downloads",
        `>=${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}`,
    ]);
    if (uvFind.status === 0 && uvFind.stdout) {
        const pyPath = uvFind.stdout.split(/\r?\n/)[0].trim();
        if (pyPath && fileExists(pyPath)) {
            const verRes = runCapture(pyPath, ["--version"]);
            const ver = parsePythonVersion(verRes.stdout || verRes.stderr);
            if (isSupportedPython(ver)) {
                return { path: pyPath, version: ver.raw };
            }
        }
    }

    // 2. Check common system python commands explicitly
    const candidates = IS_WIN
        ? [
            { cmd: "python3.13", args: [] },
            { cmd: "python", args: [] },
            { cmd: "py", args: ["-3.13"] },
            { cmd: "py", args: ["-3"] },
        ]
        : [
            { cmd: "python3.13", args: [] },
            { cmd: "python3", args: [] },
            { cmd: "python", args: [] },
        ];

    let foundOlder = null;
    for (const candidate of candidates) {
        const verRes = runCapture(candidate.cmd, [...candidate.args, "--version"]);
        if (verRes.status !== 0) continue;
        const ver = parsePythonVersion(verRes.stdout || verRes.stderr);
        if (!ver) continue;
        const exeRes = runCapture(candidate.cmd, [
            ...candidate.args,
            "-c",
            "import sys; print(sys.executable)",
        ]);
        const exePath = exeRes.status === 0 ? exeRes.stdout.split(/\r?\n/)[0].trim() : candidate.cmd;
        if (isSupportedPython(ver)) {
            return { path: exePath, version: ver.raw };
        }
        if (!foundOlder) {
            foundOlder = { path: exePath, version: ver.raw };
        }
    }

    return { path: null, version: null, older: foundOlder };
}

async function ensurePython(uvBin) {
    logStep(3, `Find or Download Python (>= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR})`);

    const found = findInstalledPython(uvBin);
    if (found.path) {
        logOk(`Found Python ${found.version} at: ${found.path}`);
        return found;
    }

    if (found.older) {
        logWarn(
            `Found Python ${found.older.version} (${found.older.path}), but MunimAI requires Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}.`
        );
    } else {
        logWarn(`Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} was not found.`);
    }

    logInfo(`Downloading and installing Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} via uv...`);
    await runStreaming(uvBin, [
        "python",
        "install",
        `${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}`,
    ]);

    const after = findInstalledPython(uvBin);
    if (!after.path) {
        throw new Error(
            `Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} installation completed, but uv could not locate it.`
        );
    }

    logOk(`Python ${after.version} installed and ready at: ${after.path}`);
    return after;
}

// ---------------------------------------------------------------------------
// Step 4: Sync MunimAI Workspace Dependencies via uv
// ---------------------------------------------------------------------------

async function syncPythonWorkspace(uvBin, repoDir, useGemini) {
    logStep(4, "Install / Sync MunimAI Python Packages");

    const args = ["sync", "--all-packages"];
    if (!useGemini) {
        // agent[ollama] brings in langchain-ollama + ollama client SDK
        args.push("--extra", "ollama");
        logInfo("Installing MunimAI workspace packages with Ollama support (--extra ollama)...");
    } else {
        // api already depends on agent[gemini] (langchain-google-genai)
        logInfo("Installing MunimAI workspace packages with Gemini API support...");
    }

    await runStreaming(uvBin, args, { cwd: repoDir });

    // Verify expected packages are importable inside .venv
    const requiredModule = useGemini ? "langchain_google_genai" : "langchain_ollama";
    const checkScript =
        `import importlib.util, sys; ` +
        `mods = ['faster_whisper', '${requiredModule}']; ` +
        `missing = [m for m in mods if importlib.util.find_spec(m) is None]; ` +
        `print(','.join(missing)); sys.exit(1 if missing else 0)`;

    const verify = runCapture(uvBin, ["run", "--no-sync", "python", "-c", checkScript], {
        cwd: repoDir,
    });
    if (verify.status !== 0) {
        throw new Error(
            `Python environment verification failed. Missing modules: ${verify.stdout || verify.stderr}`
        );
    }

    logOk(`Python workspace synced (faster-whisper + ${useGemini ? "langchain-google-genai" : "langchain-ollama"} verified).`);
}

// ---------------------------------------------------------------------------
// Step 5: Configure MunimAI (config/agent.toml, config/stt.toml, .env)
// ---------------------------------------------------------------------------

async function configureMunimAi(repoDir, options) {
    const useGemini = Boolean(options.geminiKey);
    logStep(
        5,
        useGemini
            ? `Configure MunimAI for Google Gemini (${options.geminiModel}) & faster-whisper`
            : `Configure MunimAI for Ollama (${options.ollamaModel}) & faster-whisper`
    );

    const agentTomlPath = path.join(repoDir, "config", "agent.toml");
    const sttTomlPath = path.join(repoDir, "config", "stt.toml");
    const envPath = path.join(repoDir, ".env");
    const envExamplePath = path.join(repoDir, ".env.example");

    // 1. Update config/agent.toml -> [agent.llm]
    if (!fileExists(agentTomlPath)) {
        throw new Error(`Expected config file not found: ${agentTomlPath}`);
    }
    const agentTomlBefore = await fsp.readFile(agentTomlPath, "utf8");
    const llmUpdates = useGemini
        ? { provider: "gemini", model: options.geminiModel }
        : { provider: "ollama", model: options.ollamaModel };
    const agentTomlAfter = upsertTomlSectionKeys(agentTomlBefore, "agent.llm", llmUpdates);
    await fsp.writeFile(agentTomlPath, agentTomlAfter, "utf8");
    logOk(
        `Updated ${path.relative(repoDir, agentTomlPath)}: [agent.llm] provider="${llmUpdates.provider}", model="${llmUpdates.model}"`
    );

    // 2. Update config/stt.toml -> [stt.provider]
    if (!fileExists(sttTomlPath)) {
        throw new Error(`Expected config file not found: ${sttTomlPath}`);
    }
    const sttTomlBefore = await fsp.readFile(sttTomlPath, "utf8");
    const sttUpdates = { type: "faster_whisper" };
    if (options.whisperModel) {
        sttUpdates.model_size = options.whisperModel;
    }
    const sttTomlAfter = upsertTomlSectionKeys(sttTomlBefore, "stt.provider", sttUpdates);
    await fsp.writeFile(sttTomlPath, sttTomlAfter, "utf8");

    const configuredWhisperSize =
        options.whisperModel ||
        readTomlSectionKey(sttTomlAfter, "stt.provider", "model_size") ||
        DEFAULT_WHISPER_MODEL;

    logOk(
        `Updated ${path.relative(repoDir, sttTomlPath)}: [stt.provider] type="faster_whisper", model_size="${configuredWhisperSize}"`
    );

    // 3. Ensure & update .env
    let envContent = "";
    if (fileExists(envPath)) {
        envContent = await fsp.readFile(envPath, "utf8");
    } else if (fileExists(envExamplePath)) {
        envContent = await fsp.readFile(envExamplePath, "utf8");
        logInfo("Created .env from .env.example");
    }

    const envUpdates = {
        MUNIMAI_STT_PROVIDER: "faster_whisper",
    };
    if (options.whisperModel) {
        envUpdates.MUNIMAI_STT_MODEL_SIZE = options.whisperModel;
    }
    if (useGemini) {
        envUpdates.GEMINI_API_KEY = options.geminiKey;
    }

    const envAfter = upsertEnvVars(envContent, envUpdates);
    await fsp.writeFile(envPath, envAfter, "utf8");

    if (useGemini) {
        logOk(
            `Updated .env: GEMINI_API_KEY=${maskSecret(options.geminiKey)}, MUNIMAI_STT_PROVIDER=faster_whisper`
        );
    } else {
        logOk("Updated .env: MUNIMAI_STT_PROVIDER=faster_whisper");
    }

    // Resolve effective faster-whisper model size (env var overrides .env overrides stt.toml)
    const effectiveWhisperModel =
        options.whisperModel ||
        process.env.MUNIMAI_STT_MODEL_SIZE ||
        readEnvVarFromContent(envAfter, "MUNIMAI_STT_MODEL_SIZE") ||
        configuredWhisperSize ||
        DEFAULT_WHISPER_MODEL;

    return { whisperModel: effectiveWhisperModel };
}

// ---------------------------------------------------------------------------
// Step 6a: Search & Download Ollama + qwen2.5:7b (Skipped in Gemini mode)
// ---------------------------------------------------------------------------

function getOllamaBaseUrl() {
    let host = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").trim();
    if (!/^https?:\/\//i.test(host)) {
        host = `http://${host}`;
    }
    return host.replace(/\/+$/, "");
}

function findOllamaBinary() {
    const onPath = whichExecutable("ollama");
    if (onPath) return onPath;

    const home = os.homedir();
    const candidates = IS_WIN
        ? [
            path.join(process.env.LOCALAPPDATA || "", "Programs", "Ollama", "ollama.exe"),
            path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Ollama", "ollama.exe"),
            path.join(home, "AppData", "Local", "Programs", "Ollama", "ollama.exe"),
        ]
        : IS_MAC
            ? [
                "/usr/local/bin/ollama",
                "/opt/homebrew/bin/ollama",
                "/Applications/Ollama.app/Contents/Resources/ollama",
                path.join(home, "Applications", "Ollama.app", "Contents", "Resources", "ollama"),
            ]
            : [
                "/usr/local/bin/ollama",
                "/usr/bin/ollama",
                path.join(home, ".local", "bin", "ollama"),
            ];

    for (const candidate of candidates) {
        if (candidate && fileExists(candidate)) return candidate;
    }
    return null;
}

async function ensureOllamaInstalled() {
    let ollamaBin = findOllamaBinary();
    if (ollamaBin) {
        prependPathDir(path.dirname(ollamaBin));
        const ver = runCapture(ollamaBin, ["--version"]);
        logOk(`Found Ollama: ${ver.stdout || ver.stderr || "installed"} (${ollamaBin})`);
        return ollamaBin;
    }

    logWarn("Ollama was not found on this machine. Downloading and installing Ollama...");
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-ollama-"));

    try {
        if (IS_WIN) {
            const installerPath = path.join(tempRoot, "OllamaSetup.exe");
            await downloadFile(
                "https://ollama.com/download/OllamaSetup.exe",
                installerPath,
                "OllamaSetup.exe"
            );
            logInfo("Installing Ollama silently (this may take a moment)...");
            await runStreaming(installerPath, ["/VERYSILENT", "/NORESTART"]);
            ollamaBin = findOllamaBinary();
        } else if (IS_MAC) {
            const zipPath = path.join(tempRoot, "Ollama-darwin.zip");
            await downloadFile(
                "https://ollama.com/download/Ollama-darwin.zip",
                zipPath,
                "Ollama-darwin.zip"
            );
            const extractDir = path.join(tempRoot, "extracted");
            await extractZip(zipPath, extractDir);
            const extractedApp = path.join(extractDir, "Ollama.app");
            let destApps = "/Applications";
            try {
                await fsp.access(destApps, fs.constants.W_OK);
            } catch {
                destApps = path.join(os.homedir(), "Applications");
                await fsp.mkdir(destApps, { recursive: true });
            }
            const destApp = path.join(destApps, "Ollama.app");
            await fsp.rm(destApp, { recursive: true, force: true }).catch(() => { });
            await fsp.cp(extractedApp, destApp, { recursive: true });
            const binInsideApp = path.join(destApp, "Contents", "Resources", "ollama");
            if (fileExists(binInsideApp)) {
                ollamaBin = binInsideApp;
            } else {
                ollamaBin = findOllamaBinary();
            }
        } else if (IS_LINUX) {
            const archTag = process.arch === "arm64" ? "arm64" : "amd64";
            const tgzName = `ollama-linux-${archTag}.tgz`;
            const tgzPath = path.join(tempRoot, tgzName);
            const localPrefix = path.join(os.homedir(), ".local");
            try {
                await downloadFile(
                    `https://ollama.com/download/${tgzName}`,
                    tgzPath,
                    tgzName
                );
                logInfo(`Extracting ${tgzName} into ${localPrefix}...`);
                await extractTarGz(tgzPath, localPrefix);
                const localBin = path.join(localPrefix, "bin", "ollama");
                if (fileExists(localBin)) {
                    await fsp.chmod(localBin, 0o755);
                    ollamaBin = localBin;
                }
            } catch (err) {
                logWarn(`Direct Linux tarball install failed (${err.message}); falling back to official install.sh...`);
                await runStreaming("sh", ["-c", "curl -fsSL https://ollama.com/install.sh | sh"]);
                ollamaBin = findOllamaBinary();
            }
        } else {
            throw new Error(`Automatic Ollama download is unsupported on platform '${process.platform}'.`);
        }
    } finally {
        await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => { });
    }

    if (!ollamaBin) {
        throw new Error(
            "Ollama installation finished, but the 'ollama' executable could not be found. " +
            "Please verify your Ollama installation and re-run."
        );
    }

    prependPathDir(path.dirname(ollamaBin));
    const ver = runCapture(ollamaBin, ["--version"]);
    logOk(`Ollama installed: ${ver.stdout || ver.stderr || "ready"} (${ollamaBin})`);
    return ollamaBin;
}

async function fetchOllamaTags(baseUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        const res = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function ensureOllamaServerRunning(ollamaBin) {
    const baseUrl = getOllamaBaseUrl();
    const existing = await fetchOllamaTags(baseUrl);
    if (existing) {
        logOk(`Ollama server is running at ${baseUrl}`);
        return { baseUrl, tags: existing };
    }

    logInfo(`Ollama server not responding at ${baseUrl}. Starting 'ollama serve'...`);
    const child = spawn(ollamaBin, ["serve"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
    });
    child.unref();

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 750));
        const tags = await fetchOllamaTags(baseUrl);
        if (tags) {
            logOk(`Ollama server started and healthy at ${baseUrl} (PID ${child.pid})`);
            return { baseUrl, tags };
        }
    }

    throw new Error(
        `Timed out waiting for Ollama server at ${baseUrl}. Try running 'ollama serve' manually.`
    );
}

function findMatchingOllamaModel(tagsPayload, targetModel) {
    const models = Array.isArray(tagsPayload?.models) ? tagsPayload.models : [];
    const normalizedTarget = normalizeOllamaModel(targetModel).toLowerCase();
    const targetWithLatest = normalizedTarget.includes(":")
        ? normalizedTarget
        : `${normalizedTarget}:latest`;

    for (const m of models) {
        const name = String(m?.name || m?.model || "").trim().toLowerCase();
        if (name === normalizedTarget || name === targetWithLatest) {
            return m;
        }
    }
    return null;
}

async function pullOllamaModelWithProgress(baseUrl, modelName) {
    logInfo(`Downloading Ollama model '${modelName}' from registry...`);
    const res = await fetch(`${baseUrl}/api/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: modelName, stream: true }),
    });

    if (!res.ok || !res.body) {
        throw new Error(`Ollama /api/pull returned HTTP ${res.status} ${res.statusText}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let activeDigest = null;
    let activeTracker = null;
    let lastStatus = "";

    const handleEvent = (evt) => {
        if (evt.error) {
            throw new Error(`Ollama pull error: ${evt.error}`);
        }

        const status = String(evt.status || "");
        const digest = evt.digest ? String(evt.digest) : null;
        const total = Number(evt.total || 0);
        const completed = Number(evt.completed || 0);

        if (digest && total > 0) {
            const shortDigest = digest.replace(/^sha256:/, "").slice(0, 12);
            const label = `${modelName} (${shortDigest})`;
            if (activeDigest !== digest) {
                if (activeTracker) activeTracker.finish();
                activeDigest = digest;
                activeTracker = new ProgressTracker(label, total);
            }
            activeTracker.update(completed, total);
            if (completed >= total) {
                activeTracker.finish();
                activeTracker = null;
                activeDigest = null;
            }
        } else if (status && status !== lastStatus) {
            if (activeTracker) {
                activeTracker.finish();
                activeTracker = null;
                activeDigest = null;
            }
            lastStatus = status;
            logInfo(`  [ollama] ${status}`);
        }
    };

    for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) {
                handleEvent(JSON.parse(line));
            }
            nl = buffer.indexOf("\n");
        }
    }

    if (buffer.trim()) {
        handleEvent(JSON.parse(buffer.trim()));
    }
    if (activeTracker) {
        activeTracker.finish();
    }
}

async function ensureOllamaAndModel(modelName) {
    const ollamaBin = await ensureOllamaInstalled();
    const { baseUrl, tags } = await ensureOllamaServerRunning(ollamaBin);

    logInfo(`Searching Ollama for model '${modelName}'...`);
    const existing = findMatchingOllamaModel(tags, modelName);
    if (existing) {
        const sizeInfo = existing.size ? ` (${formatBytes(existing.size)})` : "";
        logOk(`Ollama model '${existing.name}' is already downloaded${sizeInfo}.`);
        return;
    }

    logWarn(`Ollama model '${modelName}' not found locally. Starting download...`);
    try {
        await pullOllamaModelWithProgress(baseUrl, modelName);
    } catch (err) {
        logWarn(`Streaming pull via HTTP failed (${err.message}); retrying via 'ollama pull'...`);
        await runStreaming(ollamaBin, ["pull", modelName]);
    }

    // Re-verify model is now listed
    const refreshed = await fetchOllamaTags(baseUrl);
    const verified = findMatchingOllamaModel(refreshed, modelName);
    if (!verified) {
        throw new Error(`Model '${modelName}' did not appear in Ollama after download.`);
    }
    logOk(
        `Ollama model '${verified.name}' ready (${verified.size ? formatBytes(verified.size) : "verified"}).`
    );
}

// ---------------------------------------------------------------------------
// Step 6b: Search & Download Faster-Whisper Model (with verbose progress/speed)
// ---------------------------------------------------------------------------

async function ensureFasterWhisperModel(uvBin, repoDir, modelSize) {
    logInfo(`Searching local HuggingFace cache for faster-whisper model '${modelSize}'...`);

    const checkCode = `
import sys
from faster_whisper.utils import download_model
try:
    path = download_model(sys.argv[1], local_files_only=True)
    print(path)
except Exception as exc:
    print(f"MISSING: {exc}", file=sys.stderr)
    sys.exit(1)
`.trim();

    const checkRes = runCapture(
        uvBin,
        ["run", "--no-sync", "python", "-c", checkCode, modelSize],
        { cwd: repoDir }
    );

    if (checkRes.status === 0 && checkRes.stdout) {
        logOk(`Faster-Whisper model '${modelSize}' already cached at: ${checkRes.stdout}`);
        return;
    }

    logWarn(`Faster-Whisper model '${modelSize}' not found in local cache. Downloading from HuggingFace Hub...`);

    const downloadCode = `
import fnmatch, json, re, sys
from faster_whisper.utils import _MODELS, download_model
from huggingface_hub import HfApi, hf_hub_download

size_or_id = sys.argv[1]
repo_id = size_or_id if re.match(r".*/.*", size_or_id) else _MODELS.get(size_or_id)
if not repo_id:
    raise SystemExit(f"Invalid faster-whisper model size: {size_or_id}")

allow_patterns = [
    "config.json",
    "preprocessor_config.json",
    "model.bin",
    "tokenizer.json",
    "vocabulary.*",
]

def emit(payload):
    sys.stdout.write("__MUNIM_PROGRESS__" + json.dumps(payload) + "\\n")
    sys.stdout.flush()

class JsonProgressTqdm:
    def __init__(self, *args, **kwargs):
        self.total = kwargs.get("total") or 0
        self.n = kwargs.get("initial") or 0
        self.desc = kwargs.get("desc") or ""
        emit({"event": "start", "label": self.desc, "completed": self.n, "total": self.total})

    def update(self, n=1):
        self.n += n
        emit({"event": "progress", "label": self.desc, "completed": self.n, "total": self.total})

    def close(self):
        emit({"event": "done", "label": self.desc, "completed": self.n, "total": self.total})

    def refresh(self):
        pass

    def set_description(self, desc=None, refresh=True):
        if desc:
            self.desc = desc

    def reset(self, total=None):
        self.n = 0
        if total is not None:
            self.total = total

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

api = HfApi()
info = api.repo_info(repo_id=repo_id, files_metadata=True)
matched = [
    s for s in info.siblings
    if any(fnmatch.fnmatch(s.rfilename, pat) for pat in allow_patterns)
]
emit({"event": "repo", "repo_id": repo_id, "files": len(matched)})

for sibling in matched:
    fname = sibling.rfilename
    emit({"event": "file", "file": fname, "size": sibling.size or 0})
    hf_hub_download(
        repo_id=repo_id,
        filename=fname,
        tqdm_class=JsonProgressTqdm,
    )
    emit({"event": "file_done", "file": fname, "size": sibling.size or 0})

local_path = download_model(size_or_id, local_files_only=True)
emit({"event": "complete", "path": local_path})
`.trim();

    await new Promise((resolve, reject) => {
        const child = spawn(
            uvBin,
            ["run", "--no-sync", "python", "-u", "-c", downloadCode, modelSize],
            {
                cwd: repoDir,
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, HF_HUB_DISABLE_PROGRESS_BARS: "0", PYTHONUNBUFFERED: "1" },
            }
        );

        let stdoutBuf = "";
        let stderrText = "";
        let currentFile = modelSize;
        let activeTracker = null;
        let sawProgressForFile = false;
        let finalPath = null;

        const processLine = (line) => {
            if (!line.startsWith("__MUNIM_PROGRESS__")) {
                if (line.trim()) logInfo(`  [whisper] ${line.trim()}`);
                return;
            }
            let evt;
            try {
                evt = JSON.parse(line.slice("__MUNIM_PROGRESS__".length));
            } catch {
                return;
            }

            if (evt.event === "repo") {
                logInfo(`  Repository: ${evt.repo_id} (${evt.files} files to verify/download)`);
            } else if (evt.event === "file") {
                if (activeTracker) {
                    activeTracker.finish();
                    activeTracker = null;
                }
                currentFile = evt.file;
                sawProgressForFile = false;
            } else if (evt.event === "start") {
                if (activeTracker) activeTracker.finish();
                const label = `${modelSize}/${currentFile}`;
                activeTracker = new ProgressTracker(label, evt.total || 0);
                sawProgressForFile = true;
                if (evt.completed > 0) {
                    activeTracker.update(evt.completed, evt.total || 0);
                }
            } else if (evt.event === "progress") {
                if (!activeTracker) {
                    activeTracker = new ProgressTracker(`${modelSize}/${currentFile}`, evt.total || 0);
                }
                sawProgressForFile = true;
                activeTracker.update(evt.completed || 0, evt.total || 0);
            } else if (evt.event === "done") {
                if (activeTracker) {
                    activeTracker.finish();
                    activeTracker = null;
                }
            } else if (evt.event === "file_done") {
                if (activeTracker) {
                    activeTracker.finish();
                    activeTracker = null;
                } else if (!sawProgressForFile) {
                    const sizeLabel = evt.size ? ` (${formatBytes(evt.size)})` : "";
                    logOk(`  ${modelSize}/${evt.file} — cached${sizeLabel}`);
                }
            } else if (evt.event === "complete") {
                if (activeTracker) {
                    activeTracker.finish();
                    activeTracker = null;
                }
                finalPath = evt.path;
            }
        };

        child.stdout.on("data", (chunk) => {
            stdoutBuf += chunk.toString("utf8");
            let nl = stdoutBuf.indexOf("\n");
            while (nl !== -1) {
                processLine(stdoutBuf.slice(0, nl).replace(/\r$/, ""));
                stdoutBuf = stdoutBuf.slice(nl + 1);
                nl = stdoutBuf.indexOf("\n");
            }
        });

        child.stderr.on("data", (chunk) => {
            const text = chunk.toString("utf8");
            stderrText += text;
        });

        child.on("error", reject);
        child.on("close", (code) => {
            if (stdoutBuf.trim()) {
                processLine(stdoutBuf.trim());
            }
            if (activeTracker) {
                activeTracker.finish();
                activeTracker = null;
            }
            if (code === 0) {
                logOk(`Faster-Whisper model '${modelSize}' cached at: ${finalPath || "HuggingFace cache"}`);
                resolve();
            } else {
                reject(
                    new Error(
                        `Failed to download faster-whisper model '${modelSize}' (exit ${code}): ${stderrText.trim()}`
                    )
                );
            }
        });
    });
}

async function ensureAllModels(uvBin, repoDir, options, whisperModel) {
    logStep(6, "Search & Download Models");

    if (options.geminiKey) {
        logSkip(
            `Skipping Ollama & '${options.ollamaModel}' download (--gemini-key provided; using Google Gemini API).`
        );
    } else {
        await ensureOllamaAndModel(options.ollamaModel);
    }

    await ensureFasterWhisperModel(uvBin, repoDir, whisperModel);
}

// ---------------------------------------------------------------------------
// Step 7: Launch MunimAI
// ---------------------------------------------------------------------------

async function launchMunimAi(uvBin, repoDir, options, whisperModel) {
    logStep(7, "Launch MunimAI");

    const useGemini = Boolean(options.geminiKey);
    console.log("");
    console.log(`${ANSI.bold}${ANSI.green}MunimAI Setup Complete — Ready to Run!${ANSI.reset}`);
    console.log(`  Directory : ${repoDir}`);
    console.log(
        `  LLM       : ${useGemini ? `Google Gemini (${options.geminiModel}, key=${maskSecret(options.geminiKey)})` : `Ollama (${options.ollamaModel})`}`
    );
    console.log(`  STT       : faster-whisper (${whisperModel})`);
    console.log(`  Server    : http://127.0.0.1:8000 (Swagger docs: /docs)`);
    console.log("");

    if (options.setupOnly) {
        logOk("--setup-only specified; exiting without starting the MunimAI server.");
        return 0;
    }

    const runEnv = { ...process.env };
    if (useGemini) {
        runEnv.GEMINI_API_KEY = options.geminiKey;
    }

    logInfo("Starting MunimAI (uv run --no-sync munim-api)...");
    return await new Promise((resolve, reject) => {
        const child = spawn(uvBin, ["run", "--no-sync", "munim-api"], {
            cwd: repoDir,
            stdio: "inherit",
            env: runEnv,
        });

        const forwardSignal = (sig) => {
            if (!child.killed) {
                child.kill(sig);
            }
        };
        process.on("SIGINT", () => forwardSignal("SIGINT"));
        process.on("SIGTERM", () => forwardSignal("SIGTERM"));

        child.on("error", reject);
        child.on("close", (code, signal) => {
            if (signal) {
                logWarn(`MunimAI exited due to signal ${signal}`);
                resolve(0);
            } else {
                resolve(code ?? 0);
            }
        });
    });
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

export async function main() {
    const options = parseArgs();

    if (options.help) {
        printHelp();
        return 0;
    }

    const useGemini = Boolean(options.geminiKey);
    console.log("");
    console.log(`${ANSI.bold}${ANSI.cyan}╔══════════════════════════════════════════════════════════════════╗${ANSI.reset}`);
    console.log(`${ANSI.bold}${ANSI.cyan}║                      MunimAI Auto-Launcher                       ║${ANSI.reset}`);
    console.log(`${ANSI.bold}${ANSI.cyan}╚══════════════════════════════════════════════════════════════════╝${ANSI.reset}`);
    logInfo(`Platform     : ${process.platform} (${process.arch}) | Node ${process.version}`);
    logInfo(`Repository   : ${REPO_URL}`);
    logInfo(
        `LLM Mode     : ${useGemini ? `Google Gemini API (${options.geminiModel}, key=${maskSecret(options.geminiKey)})` : `Local Ollama (${options.ollamaModel})`}`
    );
    logInfo(`STT Provider : faster-whisper (${options.whisperModel || "from config/stt.toml"})`);

    const repoDir = await ensureMunimAiRepo(options);
    const uvBin = await ensureUv();
    await ensurePython(uvBin);
    await syncPythonWorkspace(uvBin, repoDir, useGemini);
    const { whisperModel } = await configureMunimAi(repoDir, options);
    await ensureAllModels(uvBin, repoDir, options, whisperModel);
    return await launchMunimAi(uvBin, repoDir, options, whisperModel);
}

const selfPath = path.resolve(fileURLToPath(import.meta.url));
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isDirectExecution =
    Boolean(entryPath) &&
    (IS_WIN ? selfPath.toLowerCase() === entryPath.toLowerCase() : selfPath === entryPath);

if (isDirectExecution) {
    main()
        .then((exitCode) => {
            process.exit(exitCode ?? 0);
        })
        .catch((err) => {
            logError(err?.message || String(err));
            process.exit(1);
        });
}
