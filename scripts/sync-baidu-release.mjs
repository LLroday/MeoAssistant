#!/usr/bin/env node
/**
 * 一键将 MeoAssistant 最新安装包（Setup.exe）与绿色便携版（Portable.exe）
 * 同步到百度网盘固定目录（默认：/MeoAssistant下载），并将旧版本自动归档到「历史版本」子目录。
 *
 * 安全说明：
 *   BaiduPCS-Go 程序、登录凭据（pcs_config.json）与下载缓存全部存放在
 *   %LOCALAPPDATA%\MeoAssistant-Sync\ 下，完全隔离于 Git 仓库，绝不泄露个人账号 Cookie。
 *
 * 用法：
 *   node scripts/sync-baidu-release.mjs                   # 默认从 GitHub Latest Release 拉取并同步
 *   node scripts/sync-baidu-release.mjs --source local    # 同步本地 release/ 目录中的最新包
 *   node scripts/sync-baidu-release.mjs --tag v0.2.0      # 指定某个 GitHub Release Tag
 *   node scripts/sync-baidu-release.mjs --dir /其他目录    # 自定义百度网盘目标目录
 *   node scripts/sync-baidu-release.mjs --login           # 仅执行百度网盘登录/切换账号
 *   node scripts/sync-baidu-release.mjs --check           # 仅安装/检测 BaiduPCS-Go 与登录状态
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REPO_SLUG = 'LLroday/MeoAssistant';
const BAIDUPCS_REPO = 'qjfoidnh/BaiduPCS-Go';

const LOCAL_APP_DATA =
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const SYNC_HOME = path.join(LOCAL_APP_DATA, 'MeoAssistant-Sync');
const BIN_DIR = path.join(SYNC_HOME, 'bin');
const CONFIG_DIR = path.join(SYNC_HOME, 'config');
const CACHE_DIR = path.join(SYNC_HOME, 'cache');
const BAIDUPCS_EXE = path.join(BIN_DIR, 'BaiduPCS-Go.exe');

function parseArgs(argv) {
  const opts = {
    source: 'github', // 'github' | 'local'
    tag: '',
    remoteDir: '/MeoAssistant下载',
    archiveSubdir: '历史版本',
    loginOnly: false,
    checkOnly: false,
    noArchive: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source' && argv[i + 1]) opts.source = argv[++i];
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (a === '--dir' && argv[i + 1]) opts.remoteDir = argv[++i];
    else if (a === '--login') opts.loginOnly = true;
    else if (a === '--check') opts.checkOnly = true;
    else if (a === '--no-archive') opts.noArchive = true;
    else if (a === '-h' || a === '--help') {
      console.log(`MeoAssistant 百度网盘一键同步工具 (BaiduPCS-Go)

用法:
  node scripts/sync-baidu-release.mjs [选项]

选项:
  --source github|local   安装包来源（默认 github：拉取 GitHub Latest Release；local：使用本地 release/）
  --tag <vX.Y.Z>          指定 GitHub Release 版本号（默认 latest）
  --dir <网盘路径>         百度网盘目标目录（默认 /MeoAssistant下载）
  --no-archive            不归档旧版 .exe，直接上传
  --login                 仅运行 BaiduPCS-Go 登录
  --check                 仅检查 BaiduPCS-Go 安装与登录状态`);
      process.exit(0);
    }
  }
  if (!opts.remoteDir.startsWith('/')) opts.remoteDir = `/${opts.remoteDir}`;
  opts.remoteDir = opts.remoteDir.replace(/\/+$/, '');
  return opts;
}

function pcsEnv() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  return {
    ...process.env,
    BAIDUPCS_GO_CONFIG_DIR: CONFIG_DIR,
  };
}

function runPcs(args, { inherit = false } = {}) {
  return spawnSync(BAIDUPCS_EXE, args, {
    env: pcsEnv(),
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'MeoAssistant-BaiduSync/1.0' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.json();
}

async function downloadFile(url, destPath, expectedSize = 0) {
  if (fs.existsSync(destPath)) {
    const st = fs.statSync(destPath);
    if (expectedSize > 0 && st.size === expectedSize) {
      console.log(`[cache] 已命中本地缓存：${path.basename(destPath)} (${(st.size / 1048576).toFixed(1)} MB)`);
      return;
    }
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.downloading`;
  console.log(`[download] 正在下载 ${path.basename(destPath)} ...`);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'MeoAssistant-BaiduSync/1.0' },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`下载失败 (${res.status}): ${url}`);
  }
  const total = Number(res.headers.get('content-length') || expectedSize || 0);
  const ws = fs.createWriteStream(tmpPath);
  let received = 0;
  let lastPct = -1;
  for await (const chunk of res.body) {
    ws.write(chunk);
    received += chunk.length;
    if (total > 0) {
      const pct = Math.floor((received * 100) / total);
      if (pct >= lastPct + 10 || pct === 100) {
        lastPct = pct;
        process.stdout.write(`\r  进度: ${pct}% (${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)   `);
      }
    }
  }
  await new Promise((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
    ws.end();
  });
  if (total > 0) process.stdout.write('\n');
  fs.renameSync(tmpPath, destPath);
}

async function ensureBaiduPcsInstalled() {
  if (fs.existsSync(BAIDUPCS_EXE)) {
    return;
  }
  console.log('[setup] 未检测到 BaiduPCS-Go，正在自动从 GitHub 下载最新版 Windows x64 客户端...');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const rel = await fetchJson(`https://api.github.com/repos/${BAIDUPCS_REPO}/releases/latest`);
  const asset = (rel.assets || []).find((a) => /windows-(x64|amd64)\.zip$/i.test(a.name));
  if (!asset) {
    throw new Error(`未在 ${BAIDUPCS_REPO} 最新 Release 中找到 windows-x64.zip`);
  }
  const zipPath = path.join(BIN_DIR, asset.name);
  await downloadFile(asset.browser_download_url, zipPath, asset.size);

  const extractDir = path.join(BIN_DIR, '_extract');
  fs.rmSync(extractDir, { recursive: true, force: true });
  const ex = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' }
  );
  if (ex.status !== 0) {
    throw new Error('解压 BaiduPCS-Go 压缩包失败');
  }

  // Locate BaiduPCS-Go.exe inside extracted tree
  function findExe(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const hit = findExe(full);
        if (hit) return hit;
      } else if (/^BaiduPCS-Go\.exe$/i.test(ent.name)) {
        return full;
      }
    }
    return null;
  }
  const foundExe = findExe(extractDir);
  if (!foundExe) {
    throw new Error('压缩包内未找到 BaiduPCS-Go.exe');
  }
  fs.copyFileSync(foundExe, BAIDUPCS_EXE);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  console.log(`[setup] BaiduPCS-Go ${rel.tag_name} 已安装到：${BAIDUPCS_EXE}`);
}

function isLoggedIn() {
  const res = runPcs(['who']);
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (/uid:\s*0\b|未登录|请先登录/i.test(out)) {
    return { ok: false, reason: 'not_logged_in', output: out.trim() };
  }
  if (!/uid:\s*[1-9]\d*/i.test(out)) {
    return { ok: false, reason: 'unknown', output: out.trim() };
  }
  // Verify list API also works (requires STOKEN/Cookies; BDUSS-only returns error -6 on ls/mv/overwrite)
  const lsRes = runPcs(['ls', '/']);
  const lsOut = `${lsRes.stdout || ''}\n${lsRes.stderr || ''}`;
  if (/代码:\s*-6|请重新登录/i.test(lsOut)) {
    return { ok: false, reason: 'missing_stoken', output: out.trim() };
  }
  return { ok: true, reason: 'ok', output: out.trim() };
}

function askLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').trim());
    });
  });
}

async function promptLoginInteractive(reason = '') {
  console.log('\n==============================================================');
  if (reason === 'missing_stoken') {
    console.log('检测到当前账号缺少 STOKEN（仅 BDUSS 会导致目录列表/覆盖上传报 -6）。');
  } else {
    console.log('百度已停用命令行账号密码登录，请使用浏览器 BDUSS + STOKEN 登录：');
  }
  console.log('  方式 A（推荐，2 步复制）：');
  console.log('    1. 浏览器登录 https://pan.baidu.com -> 按 F12 -> Application(应用) -> Cookies -> https://pan.baidu.com');
  console.log('    2. 分别复制 BDUSS 和 STOKEN 的 Value 粘贴到下方即可');
  console.log('  方式 B（整串粘贴）：');
  console.log('    也可以直接把 Network 请求头里的整串 Cookie（含 BDUSS 和 STOKEN）直接粘到第一行');
  console.log('==============================================================\n');

  const firstInput = await askLine('请粘贴 BDUSS（或整串 Cookie）后按回车 > ');
  const cleaned = firstInput.replace(/^["']|["']$/g, '').trim();
  if (!cleaned) {
    throw new Error('未输入凭据，已取消登录。');
  }

  let loginArgs;
  if (cleaned.includes(';') && /BDUSS=/i.test(cleaned)) {
    loginArgs = ['login', `-cookies=${cleaned}`];
  } else {
    const bduss = cleaned.replace(/^BDUSS=/i, '').trim();
    const stokenRaw = await askLine('请粘贴 STOKEN（同一 Cookies 列表里的 STOKEN，回车提交）> ');
    const stoken = stokenRaw.replace(/^["']|["']$/g, '').replace(/^STOKEN=/i, '').trim();
    loginArgs = stoken
      ? ['login', `-bduss=${bduss}`, `-stoken=${stoken}`]
      : ['login', `-bduss=${bduss}`];
  }

  runPcs(loginArgs, { inherit: true });
  const check = isLoggedIn();
  if (!check.ok) {
    if (check.reason === 'missing_stoken') {
      throw new Error('仍提示 -6（缺少有效 STOKEN）。请确认是从 https://pan.baidu.com 页面（而非 baidu.com 首页）复制的 BDUSS 和 STOKEN，或直接粘贴整串 Cookie。');
    }
    throw new Error('百度网盘登录失败，请确认复制的 BDUSS / STOKEN 完整且未过期后重试。');
  }
  console.log(`[auth] 登录与目录权限校验通过：${check.output}`);
}

async function resolveInstallersFromGithub(tag) {
  const apiUrl = tag
    ? `https://api.github.com/repos/${REPO_SLUG}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
  console.log(`[github] 正在查询 ${REPO_SLUG} ${tag || 'Latest'} Release...`);
  const rel = await fetchJson(apiUrl);
  const relTag = rel.tag_name || tag || 'latest';
  const assets = (rel.assets || []).filter((a) =>
    /^MeoAssistant-.*-(Setup|Portable)\.exe$/i.test(a.name)
  );
  if (!assets.length) {
    throw new Error(`Release ${relTag} 中未找到 Setup.exe 或 Portable.exe`);
  }
  const files = [];
  for (const a of assets) {
    const localPath = path.join(CACHE_DIR, relTag, a.name);
    await downloadFile(a.browser_download_url, localPath, a.size);
    files.push(localPath);
  }
  return { label: `GitHub Release ${relTag}`, files };
}

function resolveInstallersFromLocal() {
  const releaseDir = path.join(REPO_ROOT, 'release');
  if (!fs.existsSync(releaseDir)) {
    throw new Error(`本地 release 目录不存在：${releaseDir}，请先运行 npm run dist:win 或改用默认 --source github`);
  }
  const exes = fs
    .readdirSync(releaseDir)
    .filter((f) => /^MeoAssistant-.*-(Setup|Portable)\.exe$/i.test(f))
    .map((f) => {
      const fp = path.join(releaseDir, f);
      return { name: f, path: fp, mtime: fs.statSync(fp).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  const setup = exes.find((f) => /Setup\.exe$/i.test(f.name));
  const portable = exes.find((f) => /Portable\.exe$/i.test(f.name));
  const picked = [setup, portable].filter(Boolean).map((x) => x.path);
  if (!picked.length) {
    throw new Error(`本地 ${releaseDir} 中未找到 MeoAssistant-*-Setup.exe 或 Portable.exe`);
  }
  return { label: '本地 release/ 目录', files: picked };
}

function listRemoteExes(remoteDir) {
  const res = runPcs(['ls', remoteDir]);
  const out = `${res.stdout || ''}`;
  const found = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/(MeoAssistant-[^\s]+?\.exe)\s*$/i);
    if (m) found.push(m[1]);
  }
  return [...new Set(found)];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await ensureBaiduPcsInstalled();

  if (opts.loginOnly) {
    await promptLoginInteractive();
    return;
  }

  const auth = isLoggedIn();
  if (opts.checkOnly) {
    console.log(`[check] BaiduPCS-Go: ${BAIDUPCS_EXE}`);
    console.log(`[check] Config Dir:  ${CONFIG_DIR}`);
    console.log(`[check] Login:       ${auth.ok ? `已登录 (${auth.output})` : '未登录（运行 --login 即可登录）'}`);
    return;
  }

  if (!auth.ok) {
    await promptLoginInteractive(auth.reason);
  } else {
    console.log(`[auth] ${auth.output}`);
  }

  // 1. Resolve Setup.exe & Portable.exe
  const { label, files } =
    opts.source === 'local'
      ? resolveInstallersFromLocal()
      : await resolveInstallersFromGithub(opts.tag);

  const targetNames = new Set(files.map((f) => path.basename(f)));
  console.log(`\n[sync] 来源：${label}`);
  for (const f of files) {
    const mb = (fs.statSync(f).size / 1048576).toFixed(1);
    console.log(`  - ${path.basename(f)} (${mb} MB)`);
  }

  // 2. Ensure remote target directory & archive subdirectory exist
  const archiveDir = `${opts.remoteDir}/${opts.archiveSubdir}`;
  console.log(`\n[baidu] 确保网盘目录存在：${opts.remoteDir}`);
  runPcs(['mkdir', opts.remoteDir]);

  // 3. Archive older .exe files in /MeoAssistant下载 -> /MeoAssistant下载/历史版本
  if (!opts.noArchive) {
    const existingExes = listRemoteExes(opts.remoteDir);
    const oldExes = existingExes.filter((name) => !targetNames.has(name));
    if (oldExes.length > 0) {
      runPcs(['mkdir', archiveDir]);
      for (const oldName of oldExes) {
        console.log(`[baidu] 归档旧版本：${oldName} -> ${archiveDir}/`);
        runPcs(['mv', `${opts.remoteDir}/${oldName}`, `${archiveDir}/`], { inherit: true });
      }
    }
  }

  // 4. Upload files sequentially with auto-retry (avoids Baidu -6 race when multiple files query dir list concurrently)
  for (const filePath of files) {
    const fname = path.basename(filePath);
    let uploaded = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      console.log(`\n[baidu] 正在上传 (${attempt}/3)：${fname} -> ${opts.remoteDir}`);
      const up = runPcs(['upload', '--policy', 'overwrite', filePath, opts.remoteDir], { inherit: true });
      if (up.status === 0) {
        uploaded = true;
        break;
      }
      if (attempt < 3) {
        console.log(`[baidu] ${fname} 上传遇到瞬时错误，2 秒后自动重试...`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (!uploaded) {
      throw new Error(`上传失败：${fname}`);
    }
  }

  // 5. Verify remote directory listing
  console.log(`\n[baidu] 同步完成！当前 ${opts.remoteDir} 目录内容：`);
  runPcs(['ls', opts.remoteDir], { inherit: true });
  console.log('\n[tip] 首次同步后，在百度网盘里对「MeoAssistant下载」整个文件夹生成一个【永久有效】分享链接贴到 B 站简介/置顶评论即可，后续每次双击本脚本都会自动更新最新版并归档旧版，分享链接永不失效！');
}

main().catch((err) => {
  console.error('\n[sync-baidu] 错误:', err.message || err);
  process.exit(1);
});
