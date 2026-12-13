#!/usr/bin/env node
/**
 * 打包可双击运行的发行目录 + zip。
 *
 * 为什么不是 Tauri 安装包：本机无 Rust/MSVC 工具链（见 docs/ARCHITECTURE.md ADR-001），
 * 业务本身跑在独立 Node Core 里，所以发行形态就是「Core 托管前端 + 便携数据目录」。
 *
 * 用法：node scripts/package.mjs [--skip-zip]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const folder = `FineTuneStudio-${version}-win64`;
const outRoot = path.join(root, 'release');
const target = path.join(outRoot, folder);
/**
 * 打包在干净目录里进行，最后再同步到交付目录。
 * 原因：交付目录里可能有用户正在跑的实例（data/ 下 SQLite 被占用），
 * 直接压缩整目录会因文件被锁失败，也不能把运行数据打进包里。
 */
const staging = path.join(outRoot, '.pkg', folder);

const skipZip = process.argv.includes('--skip-zip');

function fail(msg) {
  console.error(`\n[package] 失败: ${msg}`);
  process.exit(1);
}

/* ------------------------------- 前置检查 ------------------------------- */
const required = [
  ['apps/host/dist/index.js', 'Core 构建产物'],
  ['apps/desktop/dist/index.html', '前端构建产物'],
  ['packages/protocol/dist/index.js', '协议包构建产物'],
  ['worker/run_worker.py', 'Python Worker'],
  ['worker/ftstudio_worker/run_runner.py', '运行模型脚本'],
];
for (const [rel, label] of required) {
  if (!fs.existsSync(path.join(root, rel))) fail(`缺少${label}: ${rel}（先执行 npm run build）`);
}

/* ------------------------------- 清理目标 ------------------------------- */
// 不直接 rmSync：Windows 上目录若被资源管理器/编辑器占着，删除会整体失败。
// 先改名挪开（rename 不受占用影响），再尽力清理旧目录。
fs.mkdirSync(outRoot, { recursive: true });
fs.rmSync(path.join(outRoot, '.pkg'), { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

let stale = null;
let inPlace = false;
// data/ 是用户的运行态（环境、模型、任务、实测数据），绝不能随"换代码"被替换掉。
// 先把 data 挪出去，替换完再放回；挪不动（Core 正在跑）就退化为就地覆盖。
const keepData = path.join(outRoot, '.keep-data');
fs.rmSync(keepData, { recursive: true, force: true });
let keptData = false;
if (fs.existsSync(target) && fs.existsSync(path.join(target, 'data'))) {
  try {
    fs.renameSync(path.join(target, 'data'), keepData);
    keptData = true;
  } catch {
    inPlace = true;
    console.warn('[package] data/ 正被占用（Core 在运行），改为就地覆盖');
  }
}
if (fs.existsSync(target) && !inPlace) {
  stale = `${target}.old-${Date.now()}`;
  try {
    fs.renameSync(target, stale);
  } catch {
    inPlace = true;
    stale = null;
    console.warn('[package] 目标目录被占用，改为就地覆盖（保留旧文件）');
    if (keptData) {
      try {
        fs.renameSync(keepData, path.join(target, 'data'));
        keptData = false;
      } catch {
        console.warn(`[package] 原 data/ 暂存在 ${keepData}，稍后请手动移回`);
      }
    }
  }
}
fs.mkdirSync(target, { recursive: true });

/* ------------------------------- 复制工具 ------------------------------- */
/** 排除缓存与 sourcemap：人工实测用不到，且体积大头。 */
function filter(src) {
  const base = path.basename(src);
  if (base === '__pycache__') return false;
  if (base.endsWith('.pyc') || base.endsWith('.map')) return false;
  if (base === '.venv' || base === 'node_modules' && src.includes(`${path.sep}worker${path.sep}`)) return false;
  return true;
}

function copy(relSrc, relDest = relSrc) {
  const src = path.join(root, relSrc);
  const dest = path.join(staging, relDest);
  if (!fs.existsSync(src)) fail(`复制源不存在: ${relSrc}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, filter });
}

/* ------------------------------- 组装目录 ------------------------------- */
copy('apps/host/dist');
copy('apps/host/package.json'); // Node 靠它判定 .js 为 ESM
copy('apps/desktop/dist');
copy('packages/protocol/dist', 'packages/protocol/dist');
copy('packages/protocol/package.json');
copy('worker');
copy('docs');
copy('README.md');

// 运行期只依赖 ws / zod / @ft/protocol；不带整棵 devDependencies
copy('node_modules/ws', 'node_modules/ws');
copy('node_modules/zod', 'node_modules/zod');
fs.mkdirSync(path.join(staging, 'node_modules/@ft'), { recursive: true });
copy('packages/protocol', 'node_modules/@ft/protocol');
fs.rmSync(path.join(staging, 'node_modules/@ft/protocol/src'), { recursive: true, force: true });

// 便携启动脚本与自检工具
fs.mkdirSync(path.join(staging, 'scripts'), { recursive: true });
for (const f of ['init-windows.ps1', 'init-wsl.sh', 'wsl-probe.ps1', 'verify-runner.mjs']) {
  copy(`scripts/${f}`);
}

/* ------------------------------- 样例数据 ------------------------------- */
const samples = [
  ['解释一下什么是 LoRA。', '', 'LoRA 是一种参数高效微调方法：冻结原模型权重，只在部分线性层旁挂一对低秩矩阵 A、B，训练时只更新这两个小矩阵。参数量通常只有原模型的千分之一量级，显存占用和训练时间都显著降低，推理时可以把 B·A 合并回原权重。'],
  ['把下面的话改写成更正式的表达：这个方案我觉得还行。', '这个方案我觉得还行。', '经评估，该方案基本可行。'],
  ['把这句话翻译成英文：模型训练已经完成。', '模型训练已经完成。', 'Model training has been completed.'],
  ['给下面这段文本起一个不超过 8 个字的标题。', '今天团队完成了数据清洗、格式转换与样本划分三项工作，并验证了训练脚本在小规模数据上的收敛情况。', '数据准备与验证完成'],
  ['判断下面这句话的情感倾向（正面/负面/中性）。', '新版本加载速度快了不少，但偶尔会闪退。', '中性（褒贬并存：速度快是正面，闪退是负面）'],
  ['用一句话总结监督微调和强化学习的区别。', '', '监督微调用标注好的目标答案直接拟合模型输出，强化学习则依据奖励信号优化策略，不要求逐 token 的标准答案。'],
  ['下面这条报错可能是什么原因？CUDA out of memory', '', '显存不足：常见原因是 batch size 或序列长度过大、模型精度未量化、梯度累积未开启，或同一张卡上有其它进程占用显存。'],
  ['把这段话压缩成 20 字以内的要点。', '我们计划在下个迭代中先补齐评估链路，再考虑接入更多训练引擎，最后统一产物导出格式。', '先补评估，再接引擎，最后统一导出。'],
  ['给「数据集」写一句提示性的说明文字，供界面使用。', '', '支持 JSONL / JSON / CSV，导入时会自动识别字段结构并校验样本。'],
  ['把这段 JSON 里的 model 字段值取出来：{"model":"qwen3-0.6b","rank":8}', '{"model":"qwen3-0.6b","rank":8}', 'qwen3-0.6b'],
  ['用中文解释 learning rate warmup 的作用。', '', '训练初期用较小的学习率逐步升到设定值，避免参数在随机初始化附近被过大的步长带偏，通常能提升大模型微调的稳定性。'],
  ['把下面的编号列表改写成一段连贯的话。', '1. 准备环境 2. 导入数据 3. 配置参数 4. 开始训练', '整个流程依次是准备环境、导入数据、配置参数，最后开始训练。'],
  ['这行代码有什么问题？for i in range(len(items)) print(items[i])', 'for i in range(len(items)) print(items[i])', '缺少冒号：应为 for i in range(len(items)): print(items[i])。'],
  ['请给出三个适合用小模型微调的场景。', '', '固定格式的信息抽取、垂直领域的客服问答、特定风格的文本改写。'],
  ['把「损失下降到 6.14」写成一句带单位与时间的中文描述。', '', '损失值在第 54 步下降到 6.14。'],
  ['解释 checkpoint 和最终产物的区别。', '', 'checkpoint 是训练过程中的中间快照，包含优化器状态，用于中断后继续训练；最终产物是训练结束导出的权重，用于推理或分发。'],
  ['用一句话说明为什么评估要看验证集而不是训练集。', '', '训练集上的 loss 只反映拟合程度，验证集才能暴露过拟合与真实泛化能力。'],
  ['把下面这句话改成更简短的技术表述：我们发现这个模型的输出有时候会重复同样的内容。', '我们发现这个模型的输出有时候会重复同样的内容。', '该模型存在重复生成问题。'],
  ['给「运行模型」页面写一句副标题。', '', '加载一次即可连续对话，回答逐字输出，可随时中断。'],
  ['如果训练 loss 一直不下降，列出两个最可能的原因。', '', '学习率过大导致震荡或过小导致停滞；也可能是数据格式与模板不匹配，模型学不到有效信号。'],
];
fs.mkdirSync(path.join(staging, 'examples'), { recursive: true });
fs.writeFileSync(
  path.join(staging, 'examples/sample-alpaca.jsonl'),
  samples.map(([instruction, input, output]) => JSON.stringify({ instruction, input, output })).join('\n') + '\n',
  'utf8',
);

/* ------------------------------- 启动脚本 ------------------------------- */
fs.writeFileSync(
  path.join(staging, 'start.cmd'),
  [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    'cd /d "%~dp0"',
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"',
    'if errorlevel 1 pause',
    '',
  ].join('\r\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(staging, 'start.ps1'),
  // PowerShell 5.1 无 BOM 会按 ANSI 解码，中文直接乱码；Node 无 utf8-sig 编码，手动拼 BOM
  '\ufeff' +
    `# FineTune Studio 启动器（便携模式：数据写在当前目录 data\\ 下）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host ''
Write-Host 'FineTune Studio ${version}' -ForegroundColor Cyan
Write-Host '----------------------' -ForegroundColor DarkGray

# 1. Node 检查
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host '未找到 node。请先安装 Node.js 22.13 或更高版本：https://nodejs.org/' -ForegroundColor Red
  Read-Host '按回车退出'
  exit 1
}
$ver = (& node -v).TrimStart('v')
if ([version]$ver -lt [version]'22.13.0') {
  Write-Host "当前 Node $ver 过低，需要 >= 22.13（内置 node:sqlite）。" -ForegroundColor Red
  Read-Host '按回车退出'
  exit 1
}
Write-Host "Node $ver" -ForegroundColor DarkGray

# 2. 选一个空闲端口（默认 7317，被占用则顺延）
function Test-Port($p) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', $p)
    $c.Close()
    return $true
  } catch { return $false }
}
$port = 7317
while ((Test-Port $port) -and $port -lt 7330) { $port++ }

# 3. 便携数据目录与端口
$env:FT_DATA_DIR = Join-Path $root 'data'
$env:FT_HOST_PORT = "$port"
New-Item -ItemType Directory -Force -Path $env:FT_DATA_DIR | Out-Null
Write-Host "数据目录 $($env:FT_DATA_DIR)" -ForegroundColor DarkGray
Write-Host "地址     http://127.0.0.1:$port" -ForegroundColor Green
Write-Host ''

# 4. 后台等就绪再开浏览器
$url = "http://127.0.0.1:$port"
Start-Job -ScriptBlock {
  param($u)
  for ($i = 0; $i -lt 120; $i++) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing "$u/api/health" -TimeoutSec 1
      if ($r.StatusCode -eq 200) { Start-Process $u; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
} -ArgumentList $url | Out-Null

# 5. 前台运行 Core（关掉窗口即停止服务）
& node 'apps\\host\\dist\\index.js'
`,
  'utf8',
);

/* ------------------------------- 使用说明 ------------------------------- */
fs.writeFileSync(
  path.join(staging, '人工实测说明.md'),
  `# FineTune Studio ${version} · 人工实测包

这是给人工验收用的便携包：解压后双击 \`start.cmd\`，浏览器会自动打开 \`http://127.0.0.1:7317\`
（端口被占用时自动顺延，窗口里会打印实际地址）。

- 数据写在包内 \`data\\\` 目录，整个文件夹可以随时删掉，不污染 \`%LOCALAPPDATA%\`。
- 关闭命令行窗口即停止服务。
- 运行环境：Windows 10/11 + Node.js ≥ 22.13（依赖内置 \`node:sqlite\`）。训练与推理需要 NVIDIA 显卡 + WSL 发行版里的 Python 环境。

## 一、第一次打开应该看到什么

1. 左栏七个工作面：总览 / 模型 / 数据集 / 训练配置 / 任务 / 实验 / 评估 / 运行模型。
2. 顶部有环境探测结果（GPU 型号、Python 版本、WSL 发行版），底部状态栏显示 \`Core 在线\`、\`实时\`。
3. 如果顶部显示 \`Core 离线\`，说明 Core 没起来，看命令行窗口的报错。

## 二、建议的人工实测路径

### A. 环境（先决条件）
1. 进入「环境」页，确认 WSL 发行版被识别、状态为可用。
2. 若是已有虚拟环境（例如 \`/home/<user>/xxx/.venv\`），点「接入已有环境」填绝对路径；
   或直接新建环境（会自动装 torch 等依赖，耗时较长）。
3. 接入后点「校验」，应看到 Python 版本、torch、CUDA 三项真实探测结果。

### B. 模型
1. 「模型」页导入模型目录（WSL 内路径如 \`/home/xxx/model/Qwen--Qwen3.5-0.8B/snapshots/master\`）。
2. 预期：识别出架构、参数量、dtype、权重文件清单；LoRA adapter 目录也能被识别为 adapter。
3. 若导入的父目录下有多个快照，应该弹出候选列表而不是猜一个。

### C. 数据集
1. 「数据集」页导入包内 \`examples\\sample-alpaca.jsonl\`（20 条 alpaca 格式）。
2. 预期：识别 schema=alpaca、样本数 20、无阻断错误；可预览、可划分 train/val。

### D. 训练
1. 「训练配置」选模型 + 数据集 + 环境，选 LoRA，rank 8。
2. 启动后：「任务」页出现实时 loss 曲线与日志；显存/速度指标在跑动。
3. 训练中点「停止（保存检查点）」，再点「恢复」，应从最近检查点续跑而不是从头开始。
4. 完成后「实验」页出现归档记录，「模型」页出现导出的 Adapter。

### E. 评估 / 合并 / 对比
1. 「评估」页从已完成任务发起，预期得到 base vs adapter 的真实 loss 与逐样本生成。
2. 「模型」页对 Adapter 执行「合并」，完成后得到新模型（\`merge_manifest.json\` 里有各文件 sha256 与自检结果）。
3. 对 Adapter 执行「Prompt 对比」，同一组 Prompt 分别用基座与 adapter 生成。

### F. 运行模型
1. 「运行模型」页：完整模型 或 基座 + Adapter，选环境，点「加载到显存」。
2. 预期：状态 加载中 → 就绪（0.8B 约 5–20 秒），顶部显示 \`cuda · bfloat16\` 与实际上下文。
3. 输入问题，回答应逐字流式出现，底部显示 \`tok / tok/s / 耗时 / 模板\`。
4. 生成中点「停止」，标记应为「已中断」，模型仍驻留可继续问。
5. 若回答跑偏或复读：点开「实际 prompt」看模板是否与训练时一致，用「模板」下拉在 auto / chat / alpaca 间切换后再试。
6. 「清空」只清上下文不重载模型；「卸载」释放显存，会话历史仍可查看。

## 三、重点看这几处「是否诚实」

- 能力矩阵里 \`no\` / \`conditional\` 的状态必须给出原因，不能显示成可用。
- 缺少依赖时应**禁用**按钮并说明，而不是点下去才报错。
- 未探测成功的项应显示「未探测」，不能假装是 0 或可用。
- 任何 loss、tokens/s、显存数字都应来自真实运行，不允许出现占位值。

## 四、出问题时

1. 命令行窗口的日志：\`data\\logs\\core.log\`。
2. 具体任务/会话的日志：\`data\\logs\\\` 下同名文件（如 \`runner-<id>.log\`）。
3. 把报错码（\`FT-EXXXX\`）+ 该段日志一起提供，比截图更有用。

## 五、已知限制

| 限制 | 表现 |
|---|---|
| 无 Rust 工具链 | 没有安装包/托盘图标，形态是本地 Web 应用（浏览器访问） |
| 未安装 bitsandbytes | QLoRA 4bit 训练不可选，界面会提示安装入口 |
| 8GB 显存 | 7B 级模型需量化；实测覆盖 tiny 与 0.6–0.8B |
| 回答按纯文本渲染 | 模型输出里的 Markdown 符号（\`**\`、\`-\`）会原样显示，不做排版 |
`,
  'utf8',
);

/* ------------------------------- 构建信息 ------------------------------- */
let commit = '';
try {
  commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
} catch {
  commit = 'unknown';
}

function dirSize(dir) {
  let total = 0;
  let files = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirSize(p);
      total += sub.bytes;
      files += sub.files;
    } else {
      total += fs.statSync(p).size;
      files += 1;
    }
  }
  return { bytes: total, files };
}

const info = {
  product: 'FineTune Studio',
  version,
  packagedAt: new Date().toISOString(),
  gitCommit: commit,
  nodeRuntime: process.version,
  requires: 'Node.js >= 22.13（node:sqlite）',
  portableDataDir: 'data/',
  defaultPort: 7317,
  contents: ['apps/host/dist (Core)', 'apps/desktop/dist (UI)', 'worker (Python)', 'packages/protocol (DTO/协议)'],
  notes: [
    'Core 以单进程托管前端，无外部服务依赖',
    '训练/推理在 WSL 发行版内的 Python 环境中执行，路径经 Provider 映射',
    '不包含 Python 虚拟环境与模型权重，需在「环境」「模型」页接入本机已有资源',
  ],
};
fs.writeFileSync(path.join(staging, 'BUILD_INFO.json'), JSON.stringify(info, null, 2), 'utf8');

/* --------------------------------- 打包 --------------------------------- */
// 同步到交付目录：只覆盖同名文件，data/（用户实测数据）保持原样
fs.cpSync(staging, target, { recursive: true, force: true });
console.log(`[package] 已同步到 ${path.relative(root, target)}${inPlace ? '（就地覆盖，data/ 未动）' : ''}`);

if (keptData) {
  try {
    fs.renameSync(keepData, path.join(target, 'data'));
    console.log('[package] 原有 data/ 已保留（环境/模型/任务记录不受影响）');
  } catch {
    console.warn(`[package] 原 data/ 未能放回，位于: ${path.relative(root, keepData)}`);
  }
}

const size = dirSize(staging);
const mb = (size.bytes / 1024 / 1024).toFixed(1);
console.log(`[package] 目录就绪: ${path.relative(root, target)}`);
console.log(`[package] ${size.files} 个文件, ${mb} MB${inPlace ? '（就地覆盖，data/ 未动）' : ''}`);

if (skipZip) {
  console.log('[package] 已跳过 zip（--skip-zip）');
  process.exit(0);
}

let zipPath = path.join(outRoot, `${folder}-${stamp}.zip`);
// 旧 zip 若被占用，就换一个唯一名字，不阻塞整个打包
try {
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
} catch {
  /* 占用：下面换名 */
}
if (fs.existsSync(zipPath)) zipPath = path.join(outRoot, `${folder}-${stamp}-${Date.now()}.zip`);
execFileSync(
  'powershell',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -Path '${staging}' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`,
  ],
  { stdio: 'inherit' },
);
const zipMb = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(1);
console.log(`[package] zip: ${path.relative(root, zipPath)} (${zipMb} MB)`);

try {
  fs.rmSync(path.join(outRoot, '.pkg'), { recursive: true, force: true });
} catch {
  console.warn('[package] staging 目录未能清理，可手动删除 release/.pkg');
}
try {
  fs.rmSync(path.join(outRoot, '.pkg'), { recursive: true, force: true });
} catch {
  console.warn('[package] staging 目录未能清理，可手动删除 release/.pkg');
}
if (stale) {
  try {
    fs.rmSync(stale, { recursive: true, force: true });
  } catch {
    console.warn(`[package] 旧目录未能自动删除，可稍后手动清理: ${path.relative(root, stale)}`);
  }
}
