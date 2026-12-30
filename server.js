'use strict';
/**
 * C 盘清理看板 · 本地扫描服务
 * 只做「扫描 + 给建议 + 打开文件夹」，绝不删除任何文件。
 * 零第三方依赖，Node 内置模块即可运行。
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile, exec } = require('child_process');

// 任何未捕获的异常都不许把服务弄死：用户正在清理时进程崩溃是最糟糕的体验
process.on('uncaughtException', (err) => {
  console.error('[未捕获异常]', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (err) => {
  console.error('[未处理的 Promise]', err && err.stack ? err.stack : err);
});

const PORT = 7788;
const SCAN_ROOT = 'C:\\';
const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

// ---------- 并发闸门：控制同时打开的目录/文件句柄数 ----------
const CONCURRENCY = 96;
let active = 0;
const waiters = [];
function acquire() {
  if (active < CONCURRENCY) { active++; return Promise.resolve(); }
  return new Promise((resolve) => waiters.push(resolve));
}
function release() {
  const next = waiters.shift();
  if (next) next(); else active--;
}

// ---------- 全局状态 ----------
const progress = {
  running: false,
  phase: 'idle', // idle | junk | full | done | stopped | error
  files: 0,
  dirs: 0,
  bytes: 0,
  current: '',
  startedAt: 0,
  finishedAt: 0,
  message: '',
};

let dirSizes = new Map();   // 目录绝对路径 -> 字节数
let bigFiles = [];          // 巨型文件
let extMap = new Map();     // 扩展名 -> { bytes, count }
let junkResult = [];        // 垃圾点统计
let totals = { files: 0, dirs: 0, bytes: 0 };
let scannedAt = 0;
let stopFlag = false;
let junkAbort = false; // 单条垃圾规则统计超时的中断开关

const BIG_FILE_MIN = 100 * 1024 * 1024; // 100MB 以上才记录
const BIG_FILE_CAP = 4000;

// ---------- 工具函数 ----------
function extOf(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0) return '无扩展名';
  return name.slice(i).toLowerCase();
}

function expandEnv(p) {
  return p.replace(/%([^%]+)%/g, (m, key) => process.env[key] || m);
}

/** 支持 * 通配符的路径展开（逐个路径段展开） */
async function globExpand(rawPath) {
  const full = expandEnv(rawPath);
  if (!full.includes('*')) return [full];

  const isAbs = /^[A-Za-z]:\\/.test(full);
  const parts = full.split('\\').filter(Boolean);
  let cursor = isAbs ? [parts[0] + '\\'] : ['.'];
  let start = isAbs ? 1 : 0;

  for (let i = start; i < parts.length; i++) {
    const seg = parts[i];
    const next = [];
    if (seg.includes('*')) {
      const re = new RegExp(
        '^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
        'i'
      );
      for (const base of cursor) {
        let entries = [];
        try { entries = await fsp.readdir(base, { withFileTypes: true }); } catch { /* 无权限 */ }
        for (const e of entries) if (re.test(e.name)) next.push(path.join(base, e.name));
      }
    } else {
      for (const base of cursor) next.push(path.join(base, seg));
    }
    cursor = next;
    if (!cursor.length) break;
  }
  return cursor;
}

/** 单个文件的体积（受并发闸门保护） */
async function statSize(full) {
  await acquire();
  try { return (await fsp.stat(full)).size; }
  catch { return 0; }
  finally { release(); }
}

/** 统计一个路径（文件或目录）的总大小与文件数 */
async function measure(target) {
  if (stopFlag || junkAbort) return { bytes: 0, files: 0, exists: true };

  let st;
  try { st = await fsp.lstat(target); } catch { return { bytes: 0, files: 0, exists: false }; }
  if (st.isFile()) {
    progress.files += 1;
    progress.bytes += st.size;
    return { bytes: st.size, files: 1, exists: true };
  }
  if (!st.isDirectory()) return { bytes: 0, files: 0, exists: true };

  let entries = null;
  await acquire();
  try { entries = await fsp.readdir(target, { withFileTypes: true }); }
  catch { /* 无权限，跳过 */ }
  finally { release(); }
  if (!entries) return { bytes: 0, files: 0, exists: true };

  let bytes = 0;
  let files = 0;
  const subdirs = [];
  const fileList = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(target, ent.name);
    if (ent.isDirectory()) subdirs.push(full);
    else if (ent.isFile()) fileList.push(full);
  }

  // 文件：并发取体积（同一层文件很多时也不会卡死）
  for (let i = 0; i < fileList.length; i += 64) {
    const sizes = await Promise.all(fileList.slice(i, i + 64).map(statSize));
    let chunkBytes = 0;
    for (const s of sizes) chunkBytes += s;
    bytes += chunkBytes;
    files += sizes.length;
    progress.files += sizes.length;
    progress.bytes += chunkBytes;
    if (stopFlag || junkAbort) return { bytes, files, exists: true };
  }

  // 子目录：分批并发
  for (let i = 0; i < subdirs.length; i += 64) {
    const rs = await Promise.all(subdirs.slice(i, i + 64).map(measure));
    for (const r of rs) { bytes += r.bytes; files += r.files; }
  }
  return { bytes, files, exists: true };
}

// ---------- 垃圾点规则 ----------
const JUNK_RULES = [
  {
    id: 'user-temp', title: '用户临时文件', risk: 'safe',
    paths: [path.join(LOCAL, 'Temp')],
    what: '各种软件运行时倒出来的临时文件，程序关掉后基本就没用了。',
    how: '全选删除即可。正在被占用删不掉的，跳过就行。',
  },
  {
    id: 'win-temp', title: 'Windows 临时文件', risk: 'safe',
    paths: ['C:\\Windows\\Temp'],
    what: '系统安装/更新过程中产生的中间文件。',
    how: '全选删除即可，删不掉的跳过。',
  },
  {
    id: 'recycle', title: '回收站', risk: 'safe',
    paths: ['C:\\$Recycle.Bin'],
    what: '你删掉但还躺在回收站里的东西。',
    how: '右键桌面回收站 → 清空回收站。',
  },
  {
    id: 'delivery', title: 'Windows 传递优化缓存', risk: 'safe',
    paths: [
      'C:\\Windows\\SoftwareDistribution\\DeliveryOptimization',
      'C:\\Windows\\ServiceProfiles\\NetworkService\\AppData\\Local\\Microsoft\\Windows\\DeliveryOptimization',
    ],
    what: '系统用来给别的电脑分发更新包的缓存。',
    how: '可以直接删。系统设置里「传递优化 → 清理」也可以。',
  },
  {
    id: 'crash', title: '崩溃转储文件', risk: 'safe',
    paths: [
      path.join(LOCAL, 'CrashDumps'),
      'C:\\Windows\\Minidump',
      'C:\\Windows\\LiveKernelReports',
    ],
    what: '软件崩溃时留下的内存快照，普通用户看不懂也用不上。',
    how: '直接删。一个崩溃文件经常几百 MB。',
  },
  {
    id: 'thumb', title: '缩略图 / 资源管理器缓存', risk: 'safe',
    paths: [path.join(LOCAL, 'Microsoft', 'Windows', 'Explorer')],
    what: '图片视频的预览小图缓存，删了会自动重建。',
    how: '直接删。个别文件被占用跳过即可。',
  },
  {
    id: 'win-update', title: 'Windows 更新下载缓存', risk: 'caution',
    paths: ['C:\\Windows\\SoftwareDistribution\\Download'],
    what: '已经装完的更新安装包，装完就没用了。',
    how: '建议用「设置 → 系统 → 存储 → 临时文件」勾选清理。不要在系统正在更新时删。',
  },
  {
    id: 'prefetch', title: 'Prefetch 预读缓存', risk: 'caution',
    paths: ['C:\\Windows\\Prefetch'],
    what: '记录软件启动习惯、加快开机的小文件。',
    how: '能删，但删完开机会变慢一点，系统会自己重建。收益不大，可不删。',
  },
  {
    id: 'winold', title: '旧版 Windows 备份', risk: 'caution',
    paths: ['C:\\Windows.old'],
    what: '系统升级时保留的上一版系统，用来「回退到旧版本」。',
    how: '确定不打算回退系统后，用「磁盘清理 → 清理系统文件」删，别手动删。',
  },
  {
    id: 'browser', title: '浏览器缓存', risk: 'safe',
    paths: [
      path.join(LOCAL, 'Google', 'Chrome', 'User Data', '*', 'Cache', 'Cache_Data'),
      path.join(LOCAL, 'Google', 'Chrome', 'User Data', '*', 'Code Cache'),
      path.join(LOCAL, 'Microsoft', 'Edge', 'User Data', '*', 'Cache', 'Cache_Data'),
      path.join(LOCAL, 'Microsoft', 'Edge', 'User Data', '*', 'Code Cache'),
      path.join(LOCAL, 'Mozilla', 'Firefox', 'Profiles', '*', 'cache2'),
    ],
    what: '网页的图片、脚本缓存，攒久了能到好几个 GB。',
    how: '关掉浏览器后删，或者浏览器设置里「清除浏览数据 → 缓存的图片和文件」。',
  },
  {
    id: 'npm', title: 'npm 缓存', risk: 'safe',
    paths: [path.join(LOCAL, 'npm-cache')],
    what: '下载过的前端依赖包副本，删了下次装依赖会重新下。',
    how: '命令行执行 npm cache clean --force。',
  },
  {
    id: 'pip', title: 'pip 缓存', risk: 'safe',
    paths: [path.join(LOCAL, 'pip', 'Cache')],
    what: 'Python 包安装时的下载缓存。',
    how: '命令行执行 pip cache purge。',
  },
  {
    id: 'installer', title: 'Windows Installer 安装缓存', risk: 'manual',
    paths: ['C:\\Windows\\Installer'],
    what: '每个装过的软件的安装记录，卸载和修复软件要用到。',
    how: '千万不要手动删！删了以后软件没法卸载也没法修复。除非用专门的清理工具分析孤立文件。',
  },
  {
    id: 'downloads', title: '下载文件夹', risk: 'manual',
    paths: [path.join(HOME, 'Downloads')],
    what: '你自己下载的所有东西，安装包、文档、素材都在里面。',
    how: '自己进去挑：装完的 .exe/.msi 安装包基本都能删。',
  },
  {
    id: 'hiber', title: '休眠文件 hiberfil.sys', risk: 'manual',
    paths: ['C:\\hiberfil.sys'],
    what: '休眠功能把内存内容存到硬盘上，文件大小约等于你的内存条容量。',
    how: '不用「休眠」的话，管理员命令行执行 powercfg /h off 可释放，代价是不能休眠。',
  },
  {
    id: 'pagefile', title: '虚拟内存 pagefile.sys', risk: 'manual',
    paths: ['C:\\pagefile.sys'],
    what: '内存不够时系统拿来顶替的硬盘空间，通常和内存条一样大甚至更大。',
    how: '不建议关。真缺空间可以调到别的盘，但会拖慢速度。',
  },
];

// ---------- 全盘扫描 ----------
async function walk(dir, depth) {
  if (stopFlag) return 0;

  let entries;
  await acquire();
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { release(); return 0; }
  release();

  let total = 0;
  const subdirs = [];
  const files = [];

  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue; // 跳过软链/junction，避免绕圈
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) subdirs.push(full);
    else if (ent.isFile()) files.push(full);
  }

  // 文件：批量取大小和时间
  for (let i = 0; i < files.length; i += 64) {
    const chunk = files.slice(i, i + 64);
    const stats = await Promise.all(chunk.map(async (full) => {
      await acquire();
      try {
        const st = await fsp.stat(full);
        return { full, size: st.size, mtime: st.mtimeMs };
      } catch {
        return null;
      } finally {
        release();
      }
    }));
    for (const r of stats) {
      if (!r) continue;
      total += r.size;
      progress.files += 1;
      progress.bytes += r.size;

      const e = extOf(path.basename(r.full));
      const bucket = extMap.get(e) || { bytes: 0, count: 0 };
      bucket.bytes += r.size;
      bucket.count += 1;
      extMap.set(e, bucket);

      if (r.size >= BIG_FILE_MIN && bigFiles.length < BIG_FILE_CAP) {
        bigFiles.push({ path: r.full, size: r.size, mtime: r.mtime });
      }
    }
  }

  // 子目录：分批并发
  for (let i = 0; i < subdirs.length; i += 64) {
    const rs = await Promise.all(subdirs.slice(i, i + 64).map((d) => walk(d, depth + 1)));
    for (const r of rs) total += r;
  }

  if (depth <= 8) dirSizes.set(dir, total);
  progress.dirs += 1;
  if (progress.dirs % 40 === 0) progress.current = dir;
  return total;
}

// ---------- 主流程 ----------
async function runScan() {
  progress.running = true;
  progress.phase = 'junk';
  progress.files = 0;
  progress.dirs = 0;
  progress.bytes = 0;
  progress.startedAt = Date.now();
  progress.finishedAt = 0;
  progress.message = '正在统计垃圾目录大小…';
  stopFlag = false;

  dirSizes = new Map();
  bigFiles = [];
  extMap = new Map();
  junkResult = [];

  try {
    // 阶段一：定向统计垃圾点（快，几十秒内出结果）
    const items = [];
    for (const rule of JUNK_RULES) {
      if (stopFlag) break;
      progress.current = rule.title;
      let bytes = 0;
      let count = 0;
      let exists = false;
      let timedOut = false;
      const foundPaths = [];

      // 单条规则最多统计 150 秒，避免某个巨型目录把整个流程拖住
      junkAbort = false;
      const timer = setTimeout(() => { junkAbort = true; }, 150000);
      try {
        for (const raw of rule.paths) {
          if (junkAbort) break;
          const list = await globExpand(raw);
          for (const p of list) {
            const r = await measure(p);
            if (r.exists) { exists = true; foundPaths.push(p); }
            bytes += r.bytes;
            count += r.files;
          }
        }
      } finally {
        clearTimeout(timer);
        timedOut = junkAbort;
        junkAbort = false;
      }

      if (exists && bytes > 0) {
        items.push({
          id: rule.id,
          title: rule.title,
          risk: rule.risk,
          what: rule.what,
          how: rule.how,
          bytes,
          files: count,
          paths: foundPaths,
          timedOut,
        });
      }
    }
    junkResult = items;

    // 阶段二：全盘扫描（慢，但能找出「哪块地方最吃空间」）
    if (!stopFlag) {
      progress.phase = 'full';
      progress.message = '正在扫描整个 C 盘，找出最占地方的目录和巨型文件…';
      await walk(SCAN_ROOT, 0);
    }

    totals = { files: progress.files, dirs: progress.dirs, bytes: progress.bytes };
    scannedAt = Date.now();
    progress.phase = stopFlag ? 'stopped' : 'done';
    progress.message = stopFlag ? '已停止扫描' : '扫描完成';
    saveCache();
  } catch (err) {
    progress.phase = 'error';
    progress.message = '扫描出错：' + err.message;
  } finally {
    progress.running = false;
    progress.finishedAt = Date.now();
  }
}

// ---------- 缓存 ----------
const CACHE_FILE = path.join(__dirname, 'result.json');

function saveCache() {
  try {
    const dirs = {};
    for (const [k, v] of dirSizes) {
      const depth = k.split('\\').filter(Boolean).length;
      if (depth <= 6) dirs[k] = v;
    }
    const payload = {
      scannedAt,
      totals,
      junkResult,
      dirs,
      bigFiles: bigFiles.slice().sort((a, b) => b.size - a.size).slice(0, 300),
      extStats: [...extMap.entries()]
        .map(([ext, v]) => ({ ext, bytes: v.bytes, count: v.count }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 60),
    };
    fs.writeFileSync(CACHE_FILE, JSON.stringify(payload), 'utf8');
  } catch (e) {
    console.error('缓存写入失败:', e.message);
  }
}

function loadCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    scannedAt = raw.scannedAt || 0;
    totals = raw.totals || totals;
    junkResult = raw.junkResult || [];
    bigFiles = (raw.bigFiles || []).map((f) => ({ ...f, advice: adviseBigFile(f.path) }));
    dirSizes = new Map(Object.entries(raw.dirs || {}));
    extMap = new Map((raw.extStats || []).map((e) => [e.ext, { bytes: e.bytes, count: e.count }]));
    progress.phase = 'done';
    progress.message = '已加载上次扫描结果';
    return true;
  } catch {
    return false;
  }
}

// ---------- 磁盘容量 ----------
function getDiskInfo() {
  return new Promise((resolve) => {
    try {
      const st = fs.statfsSync(SCAN_ROOT);
      resolve({
        total: st.blocks * st.bsize,
        free: st.bavail * st.bsize,
        used: (st.blocks - st.bfree) * st.bsize,
      });
      return;
    } catch { /* 走下面的兜底 */ }
    execFile(
      'powershell',
      ['-NoProfile', '-Command', "(Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='C:'\" | Select-Object Size,FreeSpace | ConvertTo-Json -Compress)"],
      { windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve({ total: 0, free: 0, used: 0 });
        try {
          const d = JSON.parse(stdout);
          resolve({ total: d.Size, free: d.FreeSpace, used: d.Size - d.FreeSpace });
        } catch {
          resolve({ total: 0, free: 0, used: 0 });
        }
      }
    );
  });
}

// ---------- 查询：某个目录的直接子目录 ----------
function childrenOf(parent) {
  let p = parent || SCAN_ROOT;
  if (!/^[A-Za-z]:\\?$/.test(p)) p = p.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(p)) p = p + '\\';

  const out = [];
  for (const [dir, size] of dirSizes) {
    if (path.dirname(dir) === p) {
      out.push({ path: dir, name: path.basename(dir) || dir, size });
    }
  }
  out.sort((a, b) => b.size - a.size);
  return out.slice(0, 80);
}

// ---------- 巨型文件建议 ----------
// 按路径特征判断这个文件能不能删。顺序很重要：先匹配具体的危险路径，再匹配通用规则。
const BIG_FILE_RULES = [
  // ===== 先认「有名字的东西」：软件残留、系统文件、游戏资源 =====
  // 顺序很重要：这些必须排在通用规则（dll / db / 下载目录）前面，否则会被误判
  {
    test: (p) => /\\[^\\]*-updater\\/i.test(p) && /\.(exe|msi|zip|7z)$/i.test(p),
    level: 'safe', why: '软件自动更新时下载的安装包，装完它自己不会清理',
    action: '可以直接删，下次更新会重新下载',
  },
  {
    test: (p) => /\\Temp\\/i.test(p) && /\.(exe|msi)$/i.test(p),
    level: 'safe', why: 'Temp 目录里的安装包，装完就没用了，系统迟早也会自己清',
    action: '可以直接删',
  },
  {
    test: (p) => /(setup|install|安装|update)/i.test((p.split('\\').pop() || '')) && /\.(exe|msi)$/i.test(p),
    level: 'caution', why: '从文件名看是个安装包，装完之后本身就没用了',
    action: '确认已经装好就可以删',
  },
  {
    test: (p) => /\\Trae CN\\ModularData\\ai-agent\\database\.db$/i.test(p),
    level: 'danger', why: 'Trae 的 AI 对话数据库，你所有历史对话和项目索引都在这里',
    action: '不要删，删了聊天记录全没',
  },
  {
    test: (p) => /\\Weixin\\[\d.]+\\.*WMPF.*\.bin$/i.test(p),
    level: 'danger', why: '微信的小程序运行引擎，删了小程序打不开，而且会重新下载',
    action: '不要删',
  },
  {
    test: (p) => /\\Microsoft\\Search\\Data\\.*\\Windows\.db$/i.test(p),
    level: 'caution', why: 'Windows 文件搜索索引。删了确实能省空间，但系统会自动重建，重建期间搜索很慢',
    action: '空间实在紧张再删',
  },
  {
    test: (p) => /\\steamapps\\common\\/i.test(p) && /\.(xwb|xsb|xgs|xnb|pak|bank|bundle)$/i.test(p),
    level: 'danger', why: '游戏资源包（音乐、贴图、数据），删了游戏校验失败、没声音或直接打不开',
    action: '想省空间就整个游戏卸载，别单独删',
  },
  {
    test: (p) => /\\kingsoft\\office6\\backup\\/i.test(p),
    level: 'safe', why: 'WPS 打开文档时自动存的备份副本，你的原文件还在原来的位置',
    action: '可以直接删',
  },
  {
    test: (p) => /\\WPS Cloud\\.*\\cachedata\\/i.test(p),
    level: 'safe', why: 'WPS 云盘的本地缓存，云端有原件',
    action: '可以直接删，下次打开会重新下载',
  },
  {
    test: (p) => /\\LarkShell\\sdk_storage\\/i.test(p),
    level: 'caution', why: '飞书 SDK 的本地资源包，从文件名看不出用途',
    action: '不建议动，删了可能影响飞书功能',
  },
  {
    test: (p) => /\\xwechat_files\\|\\WeChat Files\\/i.test(p) && /\.(exe|msi|apk|dmg|zip)$/i.test(p),
    level: 'caution', why: '微信里收到的安装包或压缩包，装完、解压完就没用了',
    action: '确认已经装过就可以删',
  },
  {
    test: (p) => /\\Trae CN\\(resources|app)\\|\\(d3dcompiler|vcruntime|msvcp)\d*\.dll$/i.test(p),
    level: 'danger', why: '程序自己运行需要的组件库',
    action: '不要删，删了程序打不开',
  },
  {
    test: (p) => /\\Trae CN\\ModularData\\|\\Trae CN\\User\\/i.test(p),
    level: 'danger', why: 'Trae CN 的本地数据库，存着你的对话历史和项目索引', action: '不要删',
  },
  {
    test: (p) => /\\\.ssh\\|\\\.git\\objects\\/i.test(p),
    level: 'danger', why: '密钥或版本库核心数据', action: '不要删',
  },
  {
    test: (p) => /\.(dll|sys|exe)$/i.test(p) && !/\\Downloads\\/i.test(p),
    level: 'danger', why: '程序运行依赖的组件，删了对应软件会打不开', action: '不要单独删，要卸载就卸载整个软件',
  },
  {
    test: (p) => /\\\.next\\cache\\|\\\.next\\cache$/i.test(p),
    level: 'safe', why: 'Next.js 构建缓存，删了下次构建会自动重新生成', action: '可以直接删',
  },
  {
    test: (p) => /\\node_modules\\/i.test(p),
    level: 'safe', why: '项目依赖包，删了重新 npm install 就能装回来', action: '可以删，但重装要等一会儿',
  },
  {
    test: (p) => /\\NVIDIA\\|\\GLCache\\|\\ShaderCache\\/i.test(p),
    level: 'safe', why: '显卡着色器缓存，玩游戏或开软件时会自动重建', action: '可以直接删',
  },
  {
    test: (p) => /\\User Data\\Opti?GuideOnDevice|\\User Data\\OptGuideOnDevice/i.test(p),
    level: 'safe', why: 'Chrome 自带的端侧 AI 模型（Gemini Nano），不是你装的，Chrome 后台自动下载的', action: '不用 Chrome 的 AI 功能就删，能省 3GB 以上',
  },
  {
    test: (p) => /\\ms-playwright\\/i.test(p),
    level: 'safe', why: '浏览器自动化测试用的内核', action: '不做自动化测试就删',
  },
  {
    test: (p) => /\\Cache\\|\\Code Cache\\|\\GPUCache\\|\\Crashpad\\/i.test(p),
    level: 'safe', why: '软件的缓存目录，删了会自动重建', action: '可以直接删',
  },
  {
    test: (p) => /\.(zip|7z|rar|iso|msi)$/i.test(p),
    level: 'caution', why: '安装包或压缩包，装完、解压完就没用了', action: '确认已经装好或解压过就可以删',
  },
  {
    test: (p) => /\.(mp4|mov|avi|mkv|flv)$/i.test(p),
    level: 'manual', why: '视频文件', action: '已经发出去的成品可以删，原始素材要不要留你自己定',
  },
  {
    test: (p) => /\.(csv|xlsx|db|sqlite|bak)$/i.test(p),
    level: 'manual', why: '数据文件或数据库', action: '确认业务还需要它再决定',
  },
  {
    test: (p) => /\\Downloads\\/i.test(p),
    level: 'manual', why: '你自己下载的文件', action: '进去看一眼再决定',
  },
  {
    test: (p) => /\\My work\\|\\Documents\\|\\Desktop\\/i.test(p),
    level: 'manual', why: '你的项目或文档文件', action: '确认项目还要不要',
  },
];

function adviseBigFile(filePath) {
  for (const r of BIG_FILE_RULES) {
    try {
      if (r.test(filePath)) return { level: r.level, why: r.why, action: r.action };
    } catch { /* 正则异常忽略 */ }
  }
  return { level: 'manual', why: '暂时不认识这个文件', action: '自己看一眼再决定' };
}

/** 把文件移到回收站（可恢复），不做永久删除 */
async function moveToRecycleBin(target) {
  const safe = target.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName Microsoft.VisualBasic
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${safe}', 'OnlyErrorDialogs', 'SendToRecycleBin')
  'OK'
} catch {
  'ERR:' + $_.Exception.Message
}
`;
  const r = await runPowershell(script);
  const out = (r.stdout || '').trim();
  return { ok: out === 'OK', message: out };
}

// ---------- 电源与开关机 ----------
const POWER_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'

$os = Get-CimInstance Win32_OperatingSystem
$boot = $os.LastBootUpTime
$upHours = [math]::Round(((Get-Date) - $boot).TotalHours, 1)

$fast = $null
$pwr = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power' -Name HiberbootEnabled
if ($pwr) { $fast = [int]$pwr.HiberbootEnabled }

$wake = @()
foreach ($w in @(powercfg /devicequery wake_armed 2>$null)) {
  $t = ([string]$w).Trim()
  if ($t.Length -gt 0) { $wake += $t }
}

$statesText = (@(powercfg /a 2>$null) -join ' ')
$hasS0 = $statesText -match 'S0'

[pscustomobject]@{
  upHours = $upHours
  lastBoot = $boot.ToString('yyyy-MM-dd HH:mm:ss')
  fastStartup = $fast
  wakeDevices = $wake
  hasModernStandby = $hasS0
} | ConvertTo-Json -Depth 3 -Compress
`;

async function getPowerInfo() {
  const r = await runPowershell(POWER_PS);
  if (!r.ok || !r.stdout) {
    return { ok: false, upHours: 0, lastBoot: '', fastStartup: null, wakeDevices: [], hasModernStandby: false };
  }
  try {
    const d = JSON.parse(r.stdout);
    return {
      ok: true,
      upHours: d.upHours || 0,
      lastBoot: d.lastBoot || '',
      fastStartup: d.fastStartup,
      wakeDevices: toArray(d.wakeDevices),
      hasModernStandby: !!d.hasModernStandby,
    };
  } catch (e) {
    return { ok: false, upHours: 0, lastBoot: '', fastStartup: null, wakeDevices: [], hasModernStandby: false, error: e.message };
  }
}

/**
 * 用 UAC 提权跑一段 PowerShell（普通模式也能操作，会弹一次授权框）
 * 命令用 Base64 传递，避开中文/引号编码问题。
 */
function runElevated(innerScript) {
  const b64 = Buffer.from(innerScript, 'utf16le').toString('base64');
  const launcher = `Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-EncodedCommand','${b64}' -Wait`;
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', launcher],
      { windowsHide: true, timeout: 120000 },
      (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || '').trim() })
    );
  });
}

async function fixPower() {
  const inner = `
$ErrorActionPreference = "Continue"
$r1 = "FAIL"
try {
  Set-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power" -Name HiberbootEnabled -Value 0 -Force
  $v = (Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power" -Name HiberbootEnabled).HiberbootEnabled
  if ([int]$v -eq 0) { $r1 = "OK" } else { $r1 = "STILL_ON" }
} catch { $r1 = "ERR" }

$r2 = "SKIP"
try {
  $nics = @()
  foreach ($line in @(powercfg /devicequery wake_armed 2>$null)) {
    $t = ([string]$line).Trim()
    if ($t -match 'Ethernet|Realtek|Killer|Intel.*Network|GbE|Wi-Fi|Wireless') { $nics += $t }
  }
  if ($nics.Count -eq 0) { $r2 = "NONE" }
  else {
    foreach ($n in $nics) { powercfg /devicedisablewake "$n" 2>&1 | Out-Null }
    $r2 = "OK:" + ($nics -join "|")
  }
} catch { $r2 = "ERR" }

Write-Output ("FAST=" + $r1)
Write-Output ("NIC=" + $r2)
`;
  const r = await runElevated(inner);
  const text = r.out || '';
  const fastOk = /FAST=OK/.test(text);
  const nicLine = (text.match(/NIC=(.*)/) || [])[1] || '';

  // 用真实注册表值复核，不轻信提权脚本的返回值
  const after = await getPowerInfo();
  return {
    ok: after.fastStartup === 0,
    fastStartupNow: after.fastStartup,
    nicResult: nicLine,
    elevated: r.ok,
    raw: text,
  };
}

// ---------- 自启动项 ----------
const STARTUP_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$rows = @()

$runKeys = @(
  @{ path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; type = 'hkcu' },
  @{ path = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; type = 'hklm' }
)
foreach ($rk in $runKeys) {
  if (Test-Path $rk.path) {
    $props = Get-ItemProperty $rk.path
    $props.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object {
      $rows += [pscustomobject]@{
        name = $_.Name
        command = [string]$_.Value
        type = $rk.type
      }
    }
  }
}

$sf = [Environment]::GetFolderPath('Startup')
Get-ChildItem $sf -File | ForEach-Object {
  $rows += [pscustomobject]@{
    name = $_.BaseName
    command = $_.FullName
    type = 'folder'
  }
}

$disabled = @()
$bkKey = 'HKCU:\\Software\\DiskDoctor\\DisabledStartup'
if (Test-Path $bkKey) {
  $bp = Get-ItemProperty $bkKey
  $bp.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object {
    $disabled += [pscustomobject]@{ name = $_.Name; command = [string]$_.Value }
  }
}

$procs = @()
Get-Process | Group-Object ProcessName | ForEach-Object {
  $procs += [pscustomobject]@{
    name = $_.Name
    count = $_.Count
    mb = [int][math]::Round((($_.Group | Measure-Object WorkingSet64 -Sum).Sum) / 1MB, 0)
  }
}

[pscustomobject]@{ items = $rows; disabled = $disabled; procs = $procs } | ConvertTo-Json -Depth 4 -Compress
`;

function exeNameFrom(command) {
  if (!command) return '';
  const m = String(command).match(/([^\\\/:"]+?)\.exe/i);
  return m ? m[1].trim() : '';
}

function toArray(x) {
  if (!x) return [];
  return Array.isArray(x) ? x : [x];
}

async function getStartupItems() {
  const r = await runPowershell(STARTUP_PS);
  if (!r.ok || !r.stdout) {
    return { ok: false, items: [], disabled: [], error: r.stderr || '读取失败' };
  }
  try {
    const d = JSON.parse(r.stdout);
    const items = toArray(d.items);
    const disabled = toArray(d.disabled);
    const procs = toArray(d.procs);

    // 把自启动项和当前进程占用对起来，让用户看到"这东西现在吃多少运存"
    const enriched = items.map((it) => {
      const exe = exeNameFrom(it.command).toLowerCase();
      let hit = null;
      // 只做精确匹配，避免 GoogleChromeAutoLaunch 这类名字被模糊匹配到别的 Chromium 进程
      if (exe) hit = procs.find((p) => String(p.name).toLowerCase() === exe) || null;
      return {
        name: it.name,
        command: it.command,
        type: it.type,
        exe: exeNameFrom(it.command),
        procCount: hit ? hit.count : 0,
        mb: hit ? hit.mb : 0,
      };
    }).sort((a, b) => b.mb - a.mb);

    return { ok: true, items: enriched, disabled };
  } catch (e) {
    return { ok: false, items: [], disabled: [], error: '解析失败: ' + e.message };
  }
}

/** 启用/禁用一个自启动项（只支持当前用户和启动文件夹，HKLM 需要管理员） */
async function toggleStartup(name, type, command, action) {
  const b64 = (s) => Buffer.from(String(s || ''), 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$name = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64(name)}'))
$command = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64(command)}'))
$action = '${action === 'enable' ? 'enable' : 'disable'}'
$type = '${type}'

$runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
$bkKey = 'HKCU:\\Software\\DiskDoctor\\DisabledStartup'
$bkDir = Join-Path $env:APPDATA 'DiskDoctor\\DisabledStartup'

try {
  if ($type -eq 'hkcu') {
    if ($action -eq 'disable') {
      $val = (Get-ItemPropertyValue -Path $runKey -Name $name -ErrorAction Stop)
      if (-not (Test-Path $bkKey)) { New-Item -Path $bkKey -Force | Out-Null }
      New-ItemProperty -Path $bkKey -Name $name -Value ([string]$val) -PropertyType String -Force | Out-Null
      Remove-ItemProperty -Path $runKey -Name $name -Force
    } else {
      $val = (Get-ItemPropertyValue -Path $bkKey -Name $name -ErrorAction Stop)
      New-ItemProperty -Path $runKey -Name $name -Value ([string]$val) -PropertyType String -Force | Out-Null
      Remove-ItemProperty -Path $bkKey -Name $name -Force
    }
    'OK'
  } elseif ($type -eq 'folder') {
    if (-not (Test-Path $bkDir)) { New-Item -ItemType Directory -Path $bkDir -Force | Out-Null }
    if ($action -eq 'disable') {
      $dest = Join-Path $bkDir $name
      Move-Item -LiteralPath $command -Destination $dest -Force
    } else {
      $src = Join-Path $bkDir $name
      $sf = [Environment]::GetFolderPath('Startup')
      Move-Item -LiteralPath $src -Destination (Join-Path $sf $name) -Force
    }
    'OK'
  } else {
    'ERR:这个启动项属于所有用户，需要在管理员模式下操作'
  }
} catch {
  'ERR:' + $_.Exception.Message
}
`;
  const r = await runPowershell(script);
  const out = (r.stdout || '').trim();
  if (out === 'OK') return { ok: true };
  return { ok: false, reason: out.replace(/^ERR:/, '') || '操作失败' };
}

// ---------- 内存状态与释放 ----------
/** 用 Base64 编码执行 PowerShell，避免中文/引号转义问题 */
function runPowershell(script) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 40000 },
      (err, stdout, stderr) =>
        resolve({ ok: !err, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() })
    );
  });
}

const MEM_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$totalMB = [int][math]::Round($os.TotalVisibleMemorySize / 1024, 0)
$freeMB  = [int][math]::Round($os.FreePhysicalMemory / 1024, 0)
$procs = @()
Get-Process | Group-Object ProcessName | ForEach-Object {
  $sum = ($_.Group | Measure-Object -Property WorkingSet64 -Sum).Sum
  $procs += [pscustomobject]@{
    name = $_.Name
    count = $_.Count
    mb = [int][math]::Round($sum / 1MB, 0)
  }
}
$procs = $procs | Sort-Object -Property mb -Descending | Select-Object -First 8
[pscustomobject]@{
  totalMB  = $totalMB
  freeMB   = $freeMB
  usedMB   = $totalMB - $freeMB
  topProcs = $procs
} | ConvertTo-Json -Compress -Depth 4
`;

async function getMemoryInfo() {
  const r = await runPowershell(MEM_PS);
  if (r.ok && r.stdout) {
    try {
      const d = JSON.parse(r.stdout);
      const topProcs = Array.isArray(d.topProcs) ? d.topProcs : (d.topProcs ? [d.topProcs] : []);
      return {
        ok: true,
        totalMB: d.totalMB,
        freeMB: d.freeMB,
        usedMB: d.usedMB,
        topProcs,
      };
    } catch { /* 落到下面的兜底 */ }
  }
  const totalMB = Math.round(os.totalmem() / 1048576);
  const freeMB = Math.round(os.freemem() / 1048576);
  return { ok: false, totalMB, freeMB, usedMB: totalMB - freeMB, topProcs: [] };
}

// 清空 Windows 备用内存列表（Standby List）。
// 需要 SeProfileSingleProcessPrivilege，也就是管理员权限。
const PURGE_PS = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MemPurge {
  [DllImport("ntdll.dll")] private static extern uint NtSetSystemInformation(int InfoClass, IntPtr Info, int Length);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr h, uint acc, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool LookupPrivilegeValue(string host, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool AdjustTokenPrivileges(IntPtr token, bool dis, ref TokPriv1Luid st, int len, IntPtr prev, IntPtr relen);
  [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
  [StructLayout(LayoutKind.Sequential, Pack = 1)] private struct TokPriv1Luid { public int Count; public long Luid; public int Attr; }
  public static string Run() {
    IntPtr tk;
    if (!OpenProcessToken(GetCurrentProcess(), 0x28, out tk)) return "ERR:TOKEN";
    TokPriv1Luid tp = new TokPriv1Luid();
    tp.Count = 1; tp.Attr = 2;
    if (!LookupPrivilegeValue(null, "SeProfileSingleProcessPrivilege", out tp.Luid)) return "ERR:LUID";
    if (!AdjustTokenPrivileges(tk, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) return "ERR:ADJUST";
    if (Marshal.GetLastWin32Error() == 1300) return "NEED_ADMIN";
    // 关键：第二个参数要传「指向命令值的指针」，不能直接传数字 4，否则就是访问非法地址
    IntPtr p = Marshal.AllocHGlobal(sizeof(int));
    Marshal.WriteInt32(p, 4);
    uint r = NtSetSystemInformation(80, p, sizeof(int));
    Marshal.FreeHGlobal(p);
    if (r == 0) return "OK";
    if (r == 0xC0000061) return "NEED_ADMIN";
    return "ERR:0x" + r.ToString("X8");
  }
}
'@ -ErrorAction Stop
  [MemPurge]::Run()
} catch {
  'FAIL'
}
`;

async function purgeMemory() {
  const before = await getMemoryInfo();
  const r = await runPowershell(PURGE_PS);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const after = await getMemoryInfo();

  const out = (r.stdout || '').trim();
  const succeeded = out === 'OK';

  return {
    ok: succeeded,
    needAdmin: out === 'NEED_ADMIN',
    reason: succeeded ? '' : (out || (r.stderr || '执行失败')),
    beforeFreeMB: before.freeMB,
    afterFreeMB: after.freeMB,
    freedMB: Math.max(0, after.freeMB - before.freeMB),
    memory: after,
  };
}

// ---------- 安全清理 ----------
// 设计原则：只清理规则表里标记为 safe 的项目，路径全部来自服务端硬编码规则，
// 前端只能传 id，不能传路径，从根上杜绝"删错地方"。
const cleanState = {
  running: false,
  done: 0,
  total: 0,
  current: '',
  result: null,
};

const CLEANABLE_IDS = new Set(JUNK_RULES.filter((r) => r.risk === 'safe').map((r) => r.id));

// 绝对禁止触碰的路径（防御性兜底）
const FORBIDDEN_TARGETS = new Set(
  ['C:\\', 'C:\\Windows', 'C:\\Users', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData']
    .map((p) => path.resolve(p).toLowerCase())
);

function assertCleanable(rule, target) {
  if (!rule || rule.risk !== 'safe' || !CLEANABLE_IDS.has(rule.id)) return false;
  const key = path.resolve(target).toLowerCase();
  if (FORBIDDEN_TARGETS.has(key)) return false;
  if (key.length < 12) return false; // 过短的路径一律拒绝
  // 必须落在该规则声明的路径范围内
  const allowed = rule.paths.some((raw) => {
    const base = path.resolve(expandEnv(raw)).toLowerCase();
    return key === base || key.startsWith(base + '\\');
  });
  return allowed;
}

/**
 * 低内存递归删除。
 * 不用 fs.rm(recursive)，因为它在文件量极大（十几万）时内存峰值很高，
 * 在内存紧张的机器上会把 node 进程撑爆。这里改成栈式遍历 + 分批并发，内存占用恒定。
 */
async function rmTreeLowMem(root) {
  const stack = [root];
  let ops = 0;

  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    await acquire();
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { release(); continue; }
    release();

    const files = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(full);
      else files.push(full);
    }

    for (let i = 0; i < files.length; i += 64) {
      const chunk = files.slice(i, i + 64);
      await Promise.all(chunk.map(async (f) => {
        await acquire();
        try { await fsp.unlink(f); } catch { /* 被占用则跳过 */ }
        finally { release(); }
      }));
      ops += chunk.length;
      if (ops % 2048 === 0) await new Promise((r) => setImmediate(r)); // 让出事件循环，压住内存
    }

    if (dir !== root) {
      try { await fsp.rmdir(dir); } catch { /* 非空或占用则留着 */ }
    }
  }
}

/** 用 robocopy 镜像空目录实现快速清空（保留目标目录本身） */
async function purgeDir(target) {
  const empty = path.join(__dirname, '.purge-empty');
  await fsp.mkdir(empty, { recursive: true });

  // 第一轮：robocopy 快速删除大部分
  await new Promise((resolve) => {
    execFile(
      'robocopy',
      [empty, target, '/MIR', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
      { windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      () => resolve() // robocopy 退出码 1-7 都是正常
    );
  });
  await fsp.rm(empty, { recursive: true, force: true }).catch(() => {});

  // 第二轮：低内存兜底。
  // robocopy 会跳过超过 260 字符的深路径（npm/pnpm 缓存里满地都是），这里补删。
  try {
    const left = await fsp.readdir(target);
    for (const item of left) {
      await rmTreeLowMem(path.join(target, item));
    }
  } catch { /* 目录不可读则忽略 */ }
}

async function runClean(ids) {
  cleanState.running = true;
  cleanState.done = 0;
  cleanState.total = ids.length;
  cleanState.current = '';
  cleanState.result = { items: [], freedBytes: 0 };

  const logLines = [];
  try {
    const beforeDisk = await getDiskInfo();
    logLines.push(`清理开始  ${new Date().toLocaleString('zh-CN')}`);

    for (const id of ids) {
      const rule = JUNK_RULES.find((r) => r.id === id);
      if (!rule || rule.risk !== 'safe') continue;

      cleanState.current = rule.title;
      const known = junkResult.find((j) => j.id === id);
      const expected = known ? known.bytes : 0;

      for (const raw of rule.paths) {
        let list = [];
        try { list = await globExpand(raw); } catch { continue; }
        for (const target of list) {
          if (!assertCleanable(rule, target)) continue;
          try {
            if (!fs.existsSync(target)) continue;
            await purgeDir(target);
          } catch { /* 单个目录失败不影响整体 */ }
        }
      }

      cleanState.result.items.push({ id, title: rule.title, bytes: expected });
      logLines.push(`  ${rule.title.padEnd(20)} ${(expected / 1024 ** 3).toFixed(2)} GB`);
      cleanState.done += 1;
    }

    const afterDisk = await getDiskInfo();
    cleanState.result.freedBytes = Math.max(0, afterDisk.free - beforeDisk.free);
    logLines.push(`实际释放：${(cleanState.result.freedBytes / 1024 ** 3).toFixed(2)} GB`);
    logLines.push('');

    // 已清掉的项目从结果里移除，并同步缓存
    junkResult = junkResult.filter((j) => !ids.includes(j.id));
    saveCache();
  } catch (e) {
    console.error('[清理异常]', e && e.stack ? e.stack : e);
    logLines.push(`清理过程中出错：${e.message}`);
    logLines.push('');
  } finally {
    try {
      fs.appendFileSync(path.join(__dirname, 'clean-log.txt'), logLines.join('\n'), 'utf8');
    } catch { /* 日志写不了不影响结果 */ }
    cleanState.current = '完成';
    cleanState.running = false;
  }
}

// ---------- 批量删除（只在“可删”级别内） ----------
const delState = { running: false, done: 0, total: 0, current: '', failed: 0, bytes: 0 };

async function runBatchDelete(paths) {
  delState.running = true;
  delState.done = 0;
  delState.total = paths.length;
  delState.current = '';
  delState.failed = 0;
  delState.bytes = 0;

  try {
    for (const p of paths) {
      let real;
      try { real = path.resolve(p); } catch { delState.done += 1; continue; }

      const known = bigFiles.find((f) => {
        try { return path.resolve(f.path) === real; } catch { return false; }
      });
      const adv = adviseBigFile(real);

      // 只删扫描列表里存在、且不是危险级别的
      if (!known || adv.level === 'danger') {
        delState.failed += 1;
        delState.done += 1;
        continue;
      }

      delState.current = path.basename(real);
      const r = await moveToRecycleBin(real);
      if (r.ok) {
        delState.bytes += known.size;
        bigFiles = bigFiles.filter((f) => f !== known);
      } else {
        delState.failed += 1;
      }
      delState.done += 1;
    }
  } catch (e) {
    console.error('[批量删除异常]', e && e.stack ? e.stack : e);
  } finally {
    delState.current = '完成';
    delState.running = false;
  }
}

// ---------- 本地体检（规则引擎，不联网） ----------
async function diagnose() {
  const [mem, power, disk, startup] = await Promise.all([
    getMemoryInfo(),
    getPowerInfo(),
    getDiskInfo(),
    getStartupItems(),
  ]);

  const findings = [];
  const GB = (mb) => +(mb / 1024).toFixed(1);

  // ===== 运存 =====
  const memPct = mem.totalMB > 0 ? (mem.usedMB / mem.totalMB) * 100 : 0;
  let memScore;
  if (memPct >= 90) memScore = 20;
  else if (memPct >= 85) memScore = 35;
  else if (memPct >= 70) memScore = 55;
  else if (memPct >= 50) memScore = 76;
  else memScore = 93;

  // 找出真正的大户（≥1GB）
  const bigApps = (mem.topProcs || []).filter((p) => p.mb >= 1024);
  if (bigApps.length) {
    bigApps.slice(0, 2).forEach((p) => {
      const share = mem.totalMB > 0 ? Math.round((p.mb / mem.totalMB) * 100) : 0;
      const multiWindow = p.count >= 15;
      findings.push({
        level: 'bad',
        category: '运存',
        title: `${p.name} 占用 ${GB(p.mb)} GB`,
        why: `一个应用吃掉总运存的 ${share}%，开了 ${p.count} 个进程` +
          (multiWindow ? '——进程数这么多说明你开了多个窗口或大量标签页' : ''),
        action: multiWindow
          ? '关掉多余的窗口，只留当前要用的那个'
          : '用完就退出，不要让它常驻后台',
        gain: `${GB(p.mb)} GB`,
      });
    });
  }

  // 系统压缩运存过高 = 压力大
  const compression = (mem.topProcs || []).find((p) => /Memory Compression/i.test(p.name));
  if (compression && compression.mb >= 800) {
    findings.push({
      level: 'warn',
      category: '运存',
      title: `系统在压缩运存（${compression.mb} MB）`,
      why: 'Memory Compression 涨到这么高，说明物理运存已经不够用，系统在靠压缩续命',
      action: '这不是故障，是运存不足的症状。关掉大程序或重启即可恢复',
      gain: '—',
    });
  }

  // ===== 开机 =====
  let bootScore = 100;
  if (power.fastStartup === 1) {
    bootScore -= 35;
    findings.push({
      level: 'bad',
      category: '开机',
      title: '快速启动开着，你的「关机」是假关机',
      why: '点关机时系统只是把内核休眠到硬盘，内存状态原样恢复，跟没重启差不多',
      action: '到「电源」页点「修复假关机」，会关闭快速启动',
      gain: '让重启真正生效',
    });
  }

  const upHours = power.upHours || 0;
  if (upHours >= 168) {
    bootScore -= 30;
    findings.push({
      level: 'bad',
      category: '开机',
      title: `已经 ${(upHours / 24).toFixed(1)} 天没有真正重启`,
      why: '内存碎片、驱动泄漏会持续累积，系统越用越慢',
      action: '用「重启」而不是「关机」（Shift + 关机也有效）',
      gain: '通常能降 20-40% 运存占用',
    });
  } else if (upHours >= 72) {
    bootScore -= 18;
    findings.push({
      level: 'warn',
      category: '开机',
      title: `已经 ${(upHours / 24).toFixed(1)} 天没有真正重启`,
      why: '连续运行超过三天，系统状态开始变差',
      action: '找个时间重启一次',
      gain: '建议',
    });
  }

  const startupItems = startup.items || [];
  const heavyStartup = startupItems.filter((s) => s.mb >= 300);
  if (startupItems.length >= 12) {
    bootScore -= 10;
    findings.push({
      level: 'warn',
      category: '开机',
      title: `开机自启有 ${startupItems.length} 项`,
      why: heavyStartup.length
        ? `其中 ${heavyStartup.map((s) => s.name).join('、')} 正在占运存`
        : '项目偏多，会拖慢开机速度',
      action: '到「自启动」页把不用的关掉（有备份，随时能恢复）',
      gain: heavyStartup.length ? `约 ${GB(heavyStartup.reduce((a, b) => a + b.mb, 0))} GB` : '加快开机',
    });
  }

  bootScore = Math.max(0, bootScore);

  // ===== 磁盘 =====
  const diskFreePct = disk.total > 0 ? (disk.free / disk.total) * 100 : 0;
  let diskScore;
  if (diskFreePct >= 30) diskScore = 95;
  else if (diskFreePct >= 20) diskScore = 75;
  else if (diskFreePct >= 10) diskScore = 45;
  else diskScore = 20;

  if (diskFreePct < 20) {
    findings.push({
      level: diskFreePct < 10 ? 'bad' : 'warn',
      category: '磁盘',
      title: `C 盘只剩 ${GB(disk.free / 1048576)} GB（${diskFreePct.toFixed(0)}%）`,
      why: '空间低于 20% 时，系统更新和临时文件会开始报错',
      action: '到「建议清理」页看看，或点「巨型文件」一键删除可删项',
      gain: '视清理量而定',
    });
  }

  // ===== 总评 =====
  const total = Math.round(memScore * 0.5 + bootScore * 0.25 + diskScore * 0.25);
  let grade, verdict;
  if (total >= 85) { grade = '优秀'; verdict = '状态很健康，继续保持。'; }
  else if (total >= 70) { grade = '良好'; verdict = '整体不错，有几处小问题顺手处理一下。'; }
  else if (total >= 55) { grade = '一般'; verdict = '能用，但有几项在拖后腿，按下面的清单处理会更舒服。'; }
  else if (total >= 40) { grade = '需要处理'; verdict = '有明显问题在影响你的使用体验，建议今天就动手。'; }
  else { grade = '状况不佳'; verdict = '多个关键项都不健康，优先处理标红的两三条。'; }

  // 排序：bad 优先，其次按收益大小
  const LEVEL_ORDER = { bad: 0, warn: 1, info: 2 };
  findings.sort((a, b) => (LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]));

  return {
    ok: true,
    generatedAt: Date.now(),
    total,
    grade,
    verdict,
    scores: {
      memory: Math.round(memScore),
      boot: Math.round(bootScore),
      disk: Math.round(diskScore),
    },
    metrics: {
      memPct: Math.round(memPct),
      memUsedGB: GB(mem.usedMB),
      memTotalGB: GB(mem.totalMB),
      upHours: +upHours.toFixed(1),
      lastBoot: power.lastBoot,
      fastStartup: power.fastStartup,
      diskFreeGB: GB(disk.free / 1048576),
      diskTotalGB: GB(disk.total / 1048576),
      diskFreePct: Math.round(diskFreePct),
      startupCount: startupItems.length,
      modernStandby: !!power.hasModernStandby,
    },
    findings: findings.slice(0, 8),
  };
}

// ---------- 聊天软件清理 ----------
// 原则：缓存类可以一键清；聊天文件、备份只给入口，一律不代删。
const CHAT_SCOPES = [
  {
    id: 'feishu-cache', app: '飞书', label: '内置浏览器缓存', risk: 'safe',
    desc: '飞书内置浏览器缓存的网页资源，删了会自动重新下载，不影响聊天记录',
    patterns: [
      '%APPDATA%\\LarkShell\\aha\\users\\*\\profile_explorer\\Service Worker',
      '%APPDATA%\\LarkShell\\aha\\users\\*\\profile_explorer\\Cache',
      '%APPDATA%\\LarkShell\\aha\\users\\*\\profile_explorer\\Code Cache',
      '%APPDATA%\\LarkShell\\aha\\users\\*\\profile_explorer\\GPUCache',
    ],
  },
  {
    id: 'feishu-cache-main', app: '飞书', label: '主程序网页缓存', risk: 'safe',
    desc: '飞书主窗口的网页缓存，删了会重新加载',
    patterns: [
      '%APPDATA%\\LarkShell\\CodeCache',
      '%APPDATA%\\LarkShell\\GrShaderCache',
      '%APPDATA%\\LarkShell\\GPUCache',
    ],
  },
  {
    id: 'wechat-cache', app: '微信', label: '缓存', risk: 'safe',
    desc: '微信的临时缓存，删了不影响聊天记录',
    patterns: [
      '%USERPROFILE%\\Documents\\xwechat_files\\*\\cache',
      '%USERPROFILE%\\Documents\\xwechat_files\\*\\temp',
    ],
  },
  {
    id: 'wechat-file', app: '微信', label: '聊天收到的文件', risk: 'manual',
    desc: '可能是合同、文档、压缩包。这里不代删，你自己进去挑',
    patterns: ['%USERPROFILE%\\Documents\\xwechat_files\\*\\msg\\file'],
  },
  {
    id: 'wechat-video', app: '微信', label: '聊天视频', risk: 'manual',
    desc: '聊天里收到的视频文件',
    patterns: ['%USERPROFILE%\\Documents\\xwechat_files\\*\\msg\\video'],
  },
  {
    id: 'wechat-attach', app: '微信', label: '图片附件', risk: 'manual',
    desc: '聊天中的图片和附件缩略图',
    patterns: ['%USERPROFILE%\\Documents\\xwechat_files\\*\\msg\\attach'],
  },
  {
    id: 'wechat-backup', app: '微信', label: '手机聊天备份', risk: 'manual',
    desc: '手机聊天记录的备份，手机没换过就可以删',
    patterns: ['%USERPROFILE%\\Documents\\xwechat_files\\Backup'],
  },
];

async function scanChat() {
  const out = [];
  for (const scope of CHAT_SCOPES) {
    const item = {
      id: scope.id, app: scope.app, label: scope.label, risk: scope.risk,
      desc: scope.desc || '', bytes: 0, files: 0, paths: [],
    };
    for (const pattern of scope.patterns) {
      let list = [];
      try { list = await globExpand(pattern); } catch { continue; }
      for (const p of list) {
        try {
          if (!fs.existsSync(p)) continue;
          const r = await measure(p);
          item.bytes += r.bytes;
          item.files += r.files;
          item.paths.push(p);
        } catch { /* 单个目录失败不影响整体 */ }
      }
    }
    if (item.bytes > 0) out.push(item);
  }
  return out;
}

async function cleanChat(id) {
  const scope = CHAT_SCOPES.find((s) => s.id === id);
  if (!scope) return { ok: false, reason: '未知的清理项' };
  if (scope.risk !== 'safe') return { ok: false, reason: '这一项需要你自己判断，工具不代删' };

  const before = await getDiskInfo();
  let freed = 0;
  for (const pattern of scope.patterns) {
    let list = [];
    try { list = await globExpand(pattern); } catch { continue; }
    for (const p of list) {
      try {
        if (!fs.existsSync(p)) continue;
        const size = (await measure(p)).bytes;
        await purgeDir(p);
        freed += size;
      } catch { /* skip */ }
    }
  }
  await new Promise((r) => setTimeout(r, 800));
  const after = await getDiskInfo();
  return {
    ok: true,
    label: scope.label,
    freedBytes: freed,
    diskFreedGB: +((after.free - before.free) / 1073741824).toFixed(2),
  };
}

// ---------- 清理日志（脱敏：只记类别，不记具体文件名/路径） ----------
const HISTORY_FILE = path.join(__dirname, 'clean-history.json');

function readHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function appendHistory(category, size, why, lesson) {
  try {
    const arr = readHistory();
    arr.unshift({
      at: new Date().toISOString(),
      category,
      size: Math.max(0, Math.round(size)),
      why: why || '',
      lesson: lesson || '',
    });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(arr.slice(0, 200), null, 2), 'utf8');
  } catch { /* 写不进去不影响清理结果 */ }
}

// ---------- HTTP ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
    });
  });
}

// ---------- 项目瘦身分析（只读，不动任何文件） ----------
// 识别项目里那些「删了还能再生成」的东西：构建产物、依赖、缓存、分支副本
const PROJECT_JUNK = [
  { re: /^\.next($|[-_.])/i, level: 'safe', kind: '构建产物', why: 'Next.js 每次 dev/build 都会重新生成，看到 .next-dev、.next-theme-check 这种，就是某次改版留下的构建现场', action: '可以直接删，代码一行不会少' },
  { re: /^(\.nuxt|\.svelte-kit|\.output|\.vercel|\.angular|\.astro)$/i, level: 'safe', kind: '构建产物', why: '框架的构建输出目录', action: '可以直接删，下次构建自动重建' },
  { re: /^(dist|out|release|\.parcel-cache)$/i, level: 'safe', kind: '构建产物', why: '编译输出目录', action: '可以直接删，重新构建即可' },
  { re: /^(\.turbo|\.cache|\.eslintcache|\.rollup\.cache|\.vite|\.webpack)$/i, level: 'safe', kind: '缓存', why: '构建缓存，用来加速下次构建', action: '可以删，代价是下次构建慢一点' },
  { re: /^(coverage|htmlcov|\.nyc_output)$/i, level: 'safe', kind: '缓存', why: '测试覆盖率报告', action: '可以删，重新跑测试会再生成' },
  { re: /^(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)$/i, level: 'safe', kind: '缓存', why: 'Python 字节码和工具缓存', action: '可以直接删' },
  { re: /^(build)$/i, level: 'caution', kind: '构建产物', why: '通常编译输出，但少数项目会把源码放在 build 里', action: '看一眼里面是不是编译产物再删' },
  { re: /^node_modules$/i, level: 'caution', kind: '依赖包', why: '依赖包目录，一个项目动辄几百上千个包', action: '想省空间可以删，之后要重新 npm install' },
  { re: /^(venv|\.venv|env)$/i, level: 'caution', kind: '依赖包', why: 'Python 虚拟环境', action: '删了要重新装依赖' },
  { re: /^(target|obj)$/i, level: 'caution', kind: '构建产物', why: 'Rust / Maven / .NET 的编译中间产物', action: '可以删，重新编译即可' },
  { re: /^(worktrees|\.worktrees)$/i, level: 'manual', kind: '分支副本', why: '分支工作区，每个都是完整的项目副本 + 各自的依赖', action: '用 git worktree 命令删，别直接删文件夹' },
  { re: /^\.git$/i, level: 'manual', kind: '版本库', why: '版本历史。删了所有提交记录就没了，这是唯一不能重新生成的东西', action: '别删' },
];

// 常驻验收副本：名字里带这些词的，宁可多问一句
const PROJECT_KEEP_HINT = /(^|[-_])(verify|verification|keep|prod|production|live)([-_]|$)/i;

async function analyzeProject(rawPath) {
  const cleaned = String(rawPath || '').trim().replace(/^["']+|["']+$/g, '');
  if (!cleaned) return { ok: false, reason: '先填一个项目文件夹的路径' };

  // 盘符根必须先拦：path.resolve('C:') 会解析成当前目录，等于偷偷扫了别的地方
  if (/^[A-Za-z]:[\\/]*$/.test(cleaned)) {
    return { ok: false, reason: '这是整个磁盘，填具体的项目文件夹' };
  }

  let root;
  try { root = path.resolve(cleaned.replace(/[\\/]+$/, '')); } catch { return { ok: false, reason: '路径格式不对' }; }

  // 解析后仍然是根目录的，一律拒绝
  if (path.parse(root).root === root) {
    return { ok: false, reason: '这是整个磁盘，填具体的项目文件夹' };
  }

  let st;
  try { st = await fsp.stat(root); } catch { return { ok: false, reason: '这个路径不存在' }; }
  if (!st.isDirectory()) return { ok: false, reason: '这填的是一个文件，需要文件夹' };

  // 别对整个系统盘做分析，会跑到天荒地老
  const up = root.toUpperCase();
  const BANNED = ['C:\\WINDOWS', 'C:\\PROGRAM FILES', 'C:\\PROGRAM FILES (X86)', 'C:\\PROGRAMDATA', 'C:\\USERS'];
  if (/^[A-Z]:$/.test(up) || BANNED.includes(up)) {
    return { ok: false, reason: '这是系统目录，换个具体的项目文件夹' };
  }

  const started = Date.now();
  const MAX_FILES = 800000;
  const MAX_MS = 120000;

  const items = [];
  const topMap = new Map();
  const loose = [];
  let totalBytes = 0;
  let totalFiles = 0;
  let truncated = false;

  const queue = [{ dir: root, rel: '', owner: null, top: '' }];
  let head = 0;

  while (head < queue.length) {
    const task = queue[head++];
    if (Date.now() - started > MAX_MS) { truncated = true; break; }

    let entries;
    await acquire();
    try { entries = await fsp.readdir(task.dir, { withFileTypes: true }); }
    catch { release(); continue; }
    release();

    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(task.dir, ent.name);
      const rel = task.rel ? task.rel + '/' + ent.name : ent.name;
      const top = task.top || ent.name;

      if (ent.isDirectory()) {
        let owner = task.owner;
        if (!owner) {
          const rule = PROJECT_JUNK.find((r) => r.re.test(ent.name));
          if (rule) {
            owner = { name: ent.name, rel, full, rule, bytes: 0, files: 0 };
            items.push(owner);
          }
        }
        queue.push({ dir: full, rel, owner, top });
      } else if (ent.isFile()) {
        let size = 0;
        await acquire();
        try { size = (await fsp.stat(full)).size; } catch { size = 0; }
        release();

        totalBytes += size;
        totalFiles += 1;
        if (task.owner) {
          task.owner.bytes += size;
          task.owner.files += 1;
        } else {
          topMap.set(top, (topMap.get(top) || 0) + size);
        }
        if (!task.rel) loose.push({ name: ent.name, bytes: size, ext: path.extname(ent.name).toLowerCase() });

        if (totalFiles > MAX_FILES) { truncated = true; break; }
      }
    }
    if (totalFiles > MAX_FILES) { truncated = true; break; }
  }

  // 项目类型：看根目录有哪些标志文件
  const names = new Set(loose.map((x) => x.name.toLowerCase()));
  const TYPE_MARKERS = [
    ['package.json', 'Node / 前端项目'],
    ['pnpm-lock.yaml', 'Node（pnpm）'],
    ['turbo.json', 'Node（Turborepo 单仓）'],
    ['requirements.txt', 'Python'],
    ['pyproject.toml', 'Python'],
    ['go.mod', 'Go'],
    ['cargo.toml', 'Rust'],
    ['pom.xml', 'Java（Maven）'],
    ['build.gradle', 'Java（Gradle）'],
    ['composer.json', 'PHP'],
    ['gemfile', 'Ruby'],
  ];
  const hit = TYPE_MARKERS.filter(([f]) => names.has(f)).map(([, t]) => t);
  const projectType = hit.length ? [...new Set(hit)].slice(0, 2).join(' / ') : '没识别出项目类型';

  // 根目录散落文件按类型归堆
  const EXT_GROUP = [
    { key: '截图 / 图片', exts: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'] },
    { key: '压缩包 / 备份', exts: ['.zip', '.7z', '.rar', '.tar', '.gz', '.bundle', '.bak'] },
    { key: '临时脚本', exts: ['.ps1', '.bat', '.cmd', '.sh', '.mjs', '.cjs', '.tmp'] },
    { key: '日志', exts: ['.log'] },
    { key: '文档', exts: ['.md', '.txt', '.docx', '.pdf', '.xlsx'] },
    { key: '数据文件', exts: ['.csv', '.db', '.sqlite', '.json', '.ndjson', '.parquet'] },
  ];
  const looseGroups = [];
  for (const g of EXT_GROUP) {
    const list = loose.filter((f) => g.exts.includes(f.ext));
    if (!list.length) continue;
    const bytes = list.reduce((s, f) => s + f.bytes, 0);
    looseGroups.push({
      key: g.key,
      count: list.length,
      bytes,
      ext: g.exts.includes('.csv') ? '数据' : '',
      sample: list.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((f) => f.name),
    });
  }

  // 汇总
  const sorted = items
    .map((it) => {
      let level = it.rule.level;
      let why = it.rule.why;
      if (PROJECT_KEEP_HINT.test(it.name) && level === 'caution') {
        level = 'manual';
        why = '名字看起来像常驻验收副本（用了专用依赖和环境变量），删之前先确认。' + why;
      }
      return {
        name: it.name,
        rel: it.rel,
        path: it.full,
        bytes: it.bytes,
        files: it.files,
        level,
        kind: it.rule.kind,
        why,
        action: it.rule.action,
      };
    })
    .filter((it) => it.files > 0)
    .sort((a, b) => b.bytes - a.bytes);

  const safeBytes = sorted.filter((x) => x.level === 'safe').reduce((s, x) => s + x.bytes, 0);
  const cautionBytes = sorted.filter((x) => x.level === 'caution').reduce((s, x) => s + x.bytes, 0);

  // 小于 100KB 的碎片不上卡片，否则一屏全是 0.1MB 的条目
  const visible = sorted.filter((it) => it.bytes >= 100 * 1024);

  return {
    ok: true,
    path: root,
    name: path.basename(root),
    projectType,
    totalBytes,
    totalFiles,
    truncated,
    elapsedMs: Date.now() - started,
    items: visible,
    hiddenCount: sorted.length - visible.length,
    safeBytes,
    cautionBytes,
    topDirs: [...topMap.entries()]
      .map(([name, bytes]) => ({ name, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 10),
    looseGroups,
  };
}

// 弹出系统原生的文件夹选择框（用户不想手打路径时用）
function pickFolderDialog() {
  return new Promise((resolve) => {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = "选择要分析的项目文件夹"',
      '$d.ShowNewFolderButton = $false',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
    ].join('; ');
    const b64 = Buffer.from(script, 'utf16le').toString('base64');

    execFileP('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', b64], { timeout: 120000 })
      .then(({ stdout }) => resolve({ ok: true, path: (stdout || '').trim() }))
      .catch((e) => resolve({ ok: false, reason: '选择框打不开：' + e.message }));
  });
}

function execFileP(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, Object.assign({ windowsHide: true }, opts), (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

// ---------- 桌面图标使用记录 ----------
// 数据源是 Windows 的 UserAssist（资源管理器自己记的「谁被双击过、几次、最后一次什么时候」）
// 注意：只删桌面快捷方式，绝不碰软件本体
const DESKTOP_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  'function Rot13($s){ -join ($s.ToCharArray() | ForEach-Object { $c=[int][char]$_ ; if($c -ge 65 -and $c -le 90){[char](((($c-65)+13)%26)+65)} elseif($c -ge 97 -and $c -le 122){[char](((($c-97)+13)%26)+97)} else {$_} }) }',
  '$ua=@{}',
  "$base='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\UserAssist'",
  'Get-ChildItem $base | ForEach-Object {',
  "  $ck=Join-Path $_.PSPath 'Count'",
  '  if(Test-Path $ck){',
  '    $k=Get-Item $ck',
  '    foreach($n in $k.GetValueNames()){',
  "      $b=$k.GetValue($n,\$null,'DoNotExpandEnvironmentNames')",
  '      if($b -is [byte[]] -and $b.Length -ge 68){',
  '        $runs=[BitConverter]::ToUInt32($b,4)',
  '        $ft=[BitConverter]::ToInt64($b,60)',
  '        if($ft -gt 0){ $dt=[DateTime]::FromFileTime($ft); $ua[(Rot13 $n)]=@{runs=$runs;last=$dt.ToString("yyyy-MM-dd")} }',
  '      }',
  '    }',
  '  }',
  '}',
  '$sh=New-Object -ComObject WScript.Shell',
  '$out=@()',
  "foreach($dir in @([Environment]::GetFolderPath('Desktop'), \"$env:PUBLIC\\Desktop\")){",
  '  Get-ChildItem $dir -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {',
  '    $sc=$sh.CreateShortcut($_.FullName)',
  '    $t=$sc.TargetPath',
  '    $hit=$ua[$_.FullName]',
  '    if(-not $hit -and $t){ $hit=$ua[$t] }',
  '    $out += [PSCustomObject]@{',
  '      name=$_.BaseName',
  '      lnk=$_.FullName',
  '      target=$t',
  '      created=$_.CreationTime.ToString("yyyy-MM-dd")',
  '      runs=$(if($hit){$hit.runs}else{0})',
  '      last=$(if($hit){$hit.last}else{""})',
  '    }',
  '  }',
  '}',
  '$out | ConvertTo-Json -Compress -Depth 3',
].join('\n');

async function scanDesktopApps() {
  let stdout;
  try {
    const r = await execFileP('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', DESKTOP_PS], { timeout: 90000 });
    stdout = r.stdout || '';
  } catch (e) {
    return { ok: false, reason: '读取桌面快捷方式失败：' + e.message };
  }

  let list;
  try {
    list = JSON.parse(stdout.trim() || '[]');
  } catch {
    return { ok: false, reason: '系统返回的数据解析失败' };
  }
  if (!Array.isArray(list)) list = [list];

  const now = Date.now();
  const items = list.map((x) => {
    const days = x.last ? Math.floor((now - new Date(x.last + 'T00:00:00').getTime()) / 86400000) : null;
    const ageDays = x.created ? Math.floor((now - new Date(x.created + 'T00:00:00').getTime()) / 86400000) : null;
    let level, why, action;

    if (days === null) {
      // 没有使用记录时，用「快捷方式什么时候创建的」来区分「刚装的」和「装了不用」
      if (ageDays !== null && ageDays <= 3) {
        level = 'manual';
        why = `刚装没多久（${x.created}），还没点过`;
        action = '先留着试用，过阵子再看';
      } else if (ageDays !== null && ageDays <= 30) {
        level = 'manual';
        why = `装了 ${ageDays} 天（${x.created}），还没打开过`;
        action = '刚装不久，先别急着删';
      } else if (ageDays !== null) {
        level = 'caution';
        why = `装了 ${ageDays} 天，一次都没打开过（${x.created} 就在桌面上了）`;
        action = '基本可以确定用不上，卸了吧';
      } else {
        level = 'caution';
        why = '查不到使用记录，也查不到安装时间';
        action = '自己判断一下，不用就卸';
      }
    } else if (days > 180) {
      level = 'caution';
      why = `最后一次打开是 ${x.last}，超过半年没动过`;
      action = '可以卸了，装回来也就几分钟';
    } else if (days > 60) {
      level = 'caution';
      why = `最后一次打开是 ${x.last}，${days} 天前`;
      action = '想想还用不用，不用就卸';
    } else if (days > 14) {
      level = 'manual';
      why = `${days} 天前用过，累计 ${x.runs} 次`;
      action = '还在用，留着';
    } else {
      level = 'manual';
      why = `${days === 0 ? '今天' : days + ' 天前'}用过，累计 ${x.runs} 次`;
      action = '最近在用，别动它';
    }

    return {
      name: x.name,
      lnk: x.lnk,
      target: x.target || '',
      created: x.created || '',
      ageDays,
      runs: x.runs || 0,
      last: x.last || '',
      days,
      level,
      why,
      action,
    };
  });

  // 最久没碰的排前面
  items.sort((a, b) => {
    const da = a.days === null ? 99999 : a.days;
    const db = b.days === null ? 99999 : b.days;
    return db - da;
  });

  const stale = items.filter((x) => x.level === 'caution').length;
  const active = items.filter((x) => x.level === 'manual').length;

  return {
    ok: true,
    total: items.length,
    stale,
    active,
    items,
  };
}

// 只允许删除桌面目录下的 .lnk，别的一律拒绝
async function removeDesktopShortcut(lnkPath) {
  let p;
  try { p = path.resolve(String(lnkPath || '')); } catch { return { ok: false, reason: '路径不对' }; }
  if (!/\.lnk$/i.test(p)) return { ok: false, reason: '只能删快捷方式（.lnk）' };

  const home = process.env.USERPROFILE || '';
  const pub = process.env.PUBLIC || 'C:\\Users\\Public';
  const allow = [
    path.join(home, 'Desktop').toLowerCase() + path.sep,
    path.join(home, 'OneDrive', 'Desktop').toLowerCase() + path.sep,
    path.join(pub, 'Desktop').toLowerCase() + path.sep,
  ];
  const low = p.toLowerCase();
  if (!allow.some((d) => low.startsWith(d))) {
    return { ok: false, reason: '只能删桌面上的快捷方式' };
  }
  if (!fs.existsSync(p)) return { ok: false, reason: '这个快捷方式已经不在了' };

  try {
    await moveToRecycleBin(p);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: '删除失败：' + e.message };
  }
}

// 读系统里所有「已安装软件」的卸载信息
const UNINSTALL_PS = [
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  "$k=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
  "Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -and $_.UninstallString } | Select-Object DisplayName,UninstallString | ConvertTo-Json -Compress",
].join('\n');

async function listInstalledApps() {
  const r = await execFileP('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', UNINSTALL_PS], { timeout: 60000 });
  let arr = JSON.parse((r.stdout || '').trim() || '[]');
  if (!Array.isArray(arr)) arr = [arr];
  return arr;
}

const normName = (s) => String(s || '').toLowerCase().replace(/[\s\-_.()（）·]/g, '');

// 按名字找卸载程序：双向包含，取最像的那条
async function lookupUninstaller(name) {
  const apps = await listInstalledApps();
  const target = normName(name);
  if (!target) return { ok: false, reason: '名字是空的' };

  let best = null;
  let bestScore = 0;
  for (const a of apps) {
    const dn = normName(a.DisplayName);
    if (!dn) continue;
    let score = 0;
    if (dn === target) score = 1000;
    else if (dn.includes(target)) score = 500 + target.length;
    else if (target.includes(dn)) score = 300 + dn.length;
    else continue;
    if (score > bestScore) { bestScore = score; best = a; }
  }

  if (!best) {
    return { ok: false, reason: `没找到「${name}」的卸载程序。它可能是绿色版（解压就能用、没有安装过程），这种直接删文件夹就行。` };
  }
  return { ok: true, app: best.DisplayName };
}

// 真正执行卸载：只跑注册表里登记的命令，会弹 UAC 和软件自己的卸载界面
async function runUninstaller(name) {
  const apps = await listInstalledApps();
  const target = normName(name);
  let best = null;
  let bestScore = 0;
  for (const a of apps) {
    const dn = normName(a.DisplayName);
    if (!dn) continue;
    let score = 0;
    if (dn === target) score = 1000;
    else if (dn.includes(target)) score = 500 + target.length;
    else if (target.includes(dn)) score = 300 + dn.length;
    else continue;
    if (score > bestScore) { bestScore = score; best = a; }
  }
  if (!best) return { ok: false, reason: '没找到对应的卸载程序' };

  const raw = String(best.UninstallString).trim();

  // 解析成「可执行文件 + 参数」，不要套 cmd，否则引号会被吃掉、窗口卡住
  let exe = raw;
  let args = '';
  const q = raw.match(/^"([^"]+)"\s*([\s\S]*)$/);
  if (q) {
    exe = q[1];
    args = q[2].trim();
  } else {
    // 没有引号：路径可能含空格，按第一个 .exe/.cmd/.bat 切开
    const m = raw.match(/^(.+?\.(?:exe|cmd|bat))\s*([\s\S]*)$/i);
    if (m) {
      exe = m[1];
      args = m[2].trim();
    }
  }

  // msiexec 的 /I 是「修改/修复」，改成 /X 才是直接卸载
  if (/msiexec/i.test(exe) && /^\/I\s*\{/i.test(args)) {
    args = args.replace(/^\/I\s*/i, '/X ');
  }

  const psScript = [
    `$exe = '${exe.replace(/'/g, "''")}'`,
    `$arg = '${args.replace(/'/g, "''")}'`,
    'try {',
    '  if ($arg) { Start-Process -FilePath $exe -ArgumentList $arg -Verb RunAs -ErrorAction Stop }',
    '  else { Start-Process -FilePath $exe -Verb RunAs -ErrorAction Stop }',
    '} catch { Write-Output ("ERR:" + $_.Exception.Message) }',
  ].join('\n');

  const b64 = Buffer.from(psScript, 'utf16le').toString('base64');
  let out = '';
  try {
    const r = await execFileP('powershell.exe', ['-NoProfile', '-EncodedCommand', b64], { timeout: 25000 });
    out = (r.stdout || '').trim();
  } catch (e) {
    return { ok: false, reason: '启动卸载程序失败：' + e.message };
  }
  if (out.startsWith('ERR:')) {
    return { ok: false, reason: out.slice(4) || '启动被拒绝' };
  }
  return { ok: true, app: best.DisplayName };
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (route === '/api/disk') {
    const disk = await getDiskInfo();
    return json(res, 200, disk);
  }

  if (route === '/api/memory') {
    return json(res, 200, await getMemoryInfo());
  }

  if (route === '/api/startup') {
    return json(res, 200, await getStartupItems());
  }

  if (route === '/api/power') {
    return json(res, 200, await getPowerInfo());
  }

  if (route === '/api/power/fix' && req.method === 'POST') {
    return json(res, 200, await fixPower());
  }

  if (route === '/api/diagnose') {
    return json(res, 200, await diagnose());
  }

  if (route === '/api/project') {
    const p = url.searchParams.get('path') || '';
    return json(res, 200, await analyzeProject(p));
  }

  if (route === '/api/project/pick') {
    return json(res, 200, await pickFolderDialog());
  }

  if (route === '/api/desktop') {
    return json(res, 200, await scanDesktopApps());
  }

  if (route === '/api/desktop/remove' && req.method === 'POST') {
    const body = await readBody(req);
    return json(res, 200, await removeDesktopShortcut(body.lnk));
  }

  if (route === '/api/desktop/lookup') {
    const nm = url.searchParams.get('name') || '';
    return json(res, 200, await lookupUninstaller(nm));
  }

  if (route === '/api/desktop/uninstall' && req.method === 'POST') {
    const body = await readBody(req);
    return json(res, 200, await runUninstaller(body.name));
  }

  if (route === '/api/chat') {
    const items = await scanChat();
    return json(res, 200, {
      ok: true,
      items,
      safeTotal: items.filter((x) => x.risk === 'safe').reduce((a, b) => a + b.bytes, 0),
      allTotal: items.reduce((a, b) => a + b.bytes, 0),
    });
  }

  if (route === '/api/chat/clean' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.id || typeof body.id !== 'string') return json(res, 400, { ok: false, reason: '缺少项目 id' });
    const r = await cleanChat(body.id);
    if (r.ok && r.freedBytes > 0) {
      appendHistory(
        `${r.label}（聊天软件缓存）`,
        r.freedBytes,
        '聊天软件的缓存数据，删除后聊天记录、收到的文件、登录状态全部保留，软件需要时会重新缓存。',
        '聊天软件自己不给清理入口，缓存能悄悄长到十几个 G。'
      );
    }
    return json(res, r.ok ? 200 : 403, r);
  }

  if (route === '/api/history') {
    const arr = readHistory();
    return json(res, 200, {
      ok: true,
      entries: arr,
      totalBytes: arr.reduce((s, x) => s + (x.size || 0), 0),
      count: arr.length,
    });
  }

  if (route === '/api/startup/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    const name = body.name;
    const type = body.type;
    const command = body.command;
    const action = body.action === 'enable' ? 'enable' : 'disable';
    if (!name || typeof name !== 'string') return json(res, 400, { ok: false, reason: '缺少名称' });
    if (!['hkcu', 'folder', 'hklm'].includes(type)) return json(res, 400, { ok: false, reason: '类型无效' });
    const r = await toggleStartup(name, type, command, action);
    return json(res, r.ok ? 200 : 500, r);
  }

  if (route === '/api/purge-memory' && req.method === 'POST') {
    return json(res, 200, await purgeMemory());
  }

  if (route === '/api/status') {
    return json(res, 200, {
      ...progress,
      elapsed: progress.startedAt ? (Date.now() - progress.startedAt) : 0,
      hasResult: scannedAt > 0,
      scannedAt,
    });
  }

  if (route === '/api/scan' && req.method === 'POST') {
    if (progress.running) return json(res, 200, { ok: false, reason: '正在扫描中' });
    runScan(); // 后台跑，不 await
    return json(res, 200, { ok: true });
  }

  if (route === '/api/stop' && req.method === 'POST') {
    stopFlag = true;
    return json(res, 200, { ok: true });
  }

  // 返回哪些项目允许一键清理（前端用来决定显示哪个按钮）
  if (route === '/api/cleanable') {
    return json(res, 200, { ids: [...CLEANABLE_IDS] });
  }

  if (route === '/api/clean' && req.method === 'POST') {
    const body = await readBody(req);
    const raw = Array.isArray(body.ids) ? body.ids : [];
    const ids = [...new Set(raw.filter((x) => typeof x === 'string' && CLEANABLE_IDS.has(x)))];
    if (!ids.length) return json(res, 400, { ok: false, reason: '没有可清理的项目' });
    if (cleanState.running) return json(res, 409, { ok: false, reason: '正在清理中' });
    if (progress.running) return json(res, 409, { ok: false, reason: '正在扫描中，请先等扫描结束' });
    runClean(ids).catch((e) => {
      console.error('[清理出错]', e && e.stack ? e.stack : e);
      cleanState.current = '出错';
      cleanState.running = false;
    });
    return json(res, 200, { ok: true, ids });
  }

  if (route === '/api/clean-status') {
    return json(res, 200, cleanState);
  }

  if (route === '/api/result') {
    const RISK_ORDER = { safe: 0, caution: 1, manual: 2 };
    const junk = junkResult.slice().sort((a, b) =>
      (RISK_ORDER[a.risk] - RISK_ORDER[b.risk]) || (b.bytes - a.bytes)
    );
    const disk = await getDiskInfo();
    return json(res, 200, {
      scannedAt,
      disk,
      totals,
      junk,
      junkTotal: junk.reduce((s, j) => s + j.bytes, 0),
      cleanable: [...CLEANABLE_IDS],
      topDirs: childrenOf(SCAN_ROOT),
      bigFiles: bigFiles
        .slice()
        .sort((a, b) => b.size - a.size)
        .slice(0, 300)
        // 用户删掉的文件不再显示：刷新一次就自动消失
        .filter((f) => {
          try { return fs.existsSync(f.path); } catch { return false; }
        })
        .slice(0, 200)
        .map((f) => ({ ...f, advice: adviseBigFile(f.path) })),
      extStats: [...extMap.entries()]
        .map(([ext, v]) => ({ ext, bytes: v.bytes, count: v.count }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 30),
    });
  }

  if (route === '/api/children') {
    const p = url.searchParams.get('path') || SCAN_ROOT;
    return json(res, 200, { path: p, children: childrenOf(p) });
  }

  if (route === '/api/delete-file' && req.method === 'POST') {
    const body = await readBody(req);
    const target = body.path;
    if (!target || typeof target !== 'string') {
      return json(res, 400, { ok: false, reason: '路径无效' });
    }

    let real;
    try { real = path.resolve(target); } catch { return json(res, 400, { ok: false, reason: '路径无效' }); }

    // 只允许删扫描列表里真实出现过的大文件，前端传任意路径一律拒绝
    const known = bigFiles.some((f) => {
      try { return path.resolve(f.path) === real; } catch { return false; }
    });
    if (!known) return json(res, 403, { ok: false, reason: '只能删除扫描列表里列出的文件' });

    // 危险级别直接拦截（数据库、程序组件、密钥等）
    const adv = adviseBigFile(real);
    if (adv.level === 'danger') {
      return json(res, 403, { ok: false, reason: '这个文件不建议删：' + adv.why });
    }

    try {
      const st = fs.statSync(real);
      if (!st.isFile()) return json(res, 400, { ok: false, reason: '这不是一个文件' });
    } catch {
      return json(res, 404, { ok: false, reason: '文件已经不存在了' });
    }

    const r = await moveToRecycleBin(real);
    if (!r.ok) return json(res, 500, { ok: false, reason: '删除失败：' + r.message });

    bigFiles = bigFiles.filter((f) => {
      try { return path.resolve(f.path) !== real; } catch { return true; }
    });
    return json(res, 200, { ok: true });
  }

  if (route === '/api/delete-batch' && req.method === 'POST') {
    const body = await readBody(req);
    const paths = Array.isArray(body.paths) ? body.paths.filter((x) => typeof x === 'string') : [];
    if (!paths.length) return json(res, 400, { ok: false, reason: '没有要删除的文件' });
    if (delState.running) return json(res, 409, { ok: false, reason: '正在删除中，请稍等' });
    if (paths.length > 500) return json(res, 400, { ok: false, reason: '一次最多删 500 个文件' });
    runBatchDelete(paths).catch((e) => {
      console.error('[批量删除出错]', e && e.stack ? e.stack : e);
      delState.running = false;
    });
    return json(res, 200, { ok: true, count: paths.length });
  }

  if (route === '/api/delete-status') {
    return json(res, 200, delState);
  }

  if (route === '/api/open' && req.method === 'POST') {
    const body = await readBody(req);
    const target = body.path;
    if (!target || typeof target !== 'string') return json(res, 400, { ok: false });
    // 只允许打开 C 盘上真实存在的路径
    try {
      const real = path.resolve(target);
      if (!/^[A-Za-z]:\\/i.test(real)) return json(res, 400, { ok: false, reason: '只支持本地盘符路径' });
      if (!fs.existsSync(real)) return json(res, 404, { ok: false, reason: '路径不存在' });
      const st = fs.statSync(real);
      // 必须用 cmd 风格命令行：路径常带空格，execFile 的数组参数会被再包一层引号，
      // explorer 收到 "/select,\"...\"" 就解析失败、页面不弹窗。
      const safe = real.replace(/"/g, '');
      const cmdLine = st.isDirectory()
        ? `explorer.exe "${safe}"`
        : `explorer.exe /select,"${safe}"`;
      exec(cmdLine, { windowsHide: true }, () => {
        // explorer.exe 的退出码不可靠（通常返回 1），这里忽略
      });
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { ok: false, reason: e.message });
    }
  }

  return json(res, 404, { error: 'not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname.startsWith('/api/')) {
    try { await handleApi(req, res, url); }
    catch (e) { json(res, 500, { error: e.message }); }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const file = path.join(__dirname, 'public', 'index.html');
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(500); res.end('index.html 缺失'); return; }
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

loadCache();

const START_URL = `http://127.0.0.1:${PORT}`;

function openBrowser() {
  if (process.argv.includes('--no-open')) return;
  execFile('cmd', ['/c', 'start', '', START_URL], { windowsHide: true }, () => {});
}

// 端口被占用：大概率是工具已经开着一个了，直接把页面给他打开，不要报错闪退
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log('  端口 ' + PORT + ' 已被占用 —— 工具可能已经在运行了。');
    console.log('  我直接帮你打开已有页面：' + START_URL);
    console.log('');
    openBrowser();
    setTimeout(() => process.exit(0), 1200);
    return;
  }
  console.error('  启动失败：' + err.message);
  console.error('');
  console.error('  按 Ctrl+C 退出，或把这个报错截图发给开发者。');
  setTimeout(() => process.exit(1), 60000);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  C 盘清理看板已启动');
  console.log('  地址：' + START_URL);
  console.log('  关闭这个黑窗口就等于关掉工具。');
  console.log('');
  openBrowser();
});
