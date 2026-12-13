import { describe, expect, it, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath, formatCandidates, normalizeImportPath, resolveImportTarget, suggestName } from './import-resolve.js';
import { inspectModelDir } from './inspect.js';

const roots: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-resolve-'));
  roots.push(d);
  return d;
}
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function makeModel(root: string, arch = 'Qwen2ForCausalLM', adapter = false): void {
  fs.mkdirSync(root, { recursive: true });
  if (adapter) {
    fs.writeFileSync(path.join(root, 'adapter_config.json'), JSON.stringify({ r: 8, lora_alpha: 16, target_modules: ['q_proj'] }));
    fs.writeFileSync(path.join(root, 'adapter_model.safetensors'), Buffer.alloc(16));
  } else {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ architectures: [arch], hidden_size: 64, num_hidden_layers: 2, vocab_size: 256 }));
    fs.writeFileSync(path.join(root, 'model.safetensors'), Buffer.alloc(16));
  }
  fs.writeFileSync(path.join(root, 'tokenizer.json'), '{}');
}

describe('normalizeImportPath', () => {
  it('拒绝相对路径（否则会以 Core 工作目录为基准）', () => {
    expect(() => normalizeImportPath('models/foo')).toThrow(/绝对路径/);
    expect(() => normalizeImportPath('./qwen')).toThrow(/绝对路径/);
  });

  it('去掉引号与尾部分隔符', () => {
    expect(normalizeImportPath('"/home/chan/m/"').value).toBe('/home/chan/m');
    expect(normalizeImportPath("'D:\\models\\q\\'").value).toBe('D:\\models\\q');
  });

  it('UNC 产物转 Linux 路径并解析发行版', () => {
    const n = normalizeImportPath('\\\\wsl.localhost\\Ubuntu\\home\\chan\\m\\snapshots\\master');
    expect(n.kind).toBe('unc-wsl');
    expect(n.distro).toBe('Ubuntu');
    expect(n.value).toBe('/home/chan/m/snapshots/master');
  });

  it('兼容 \\\\wsl$ 写法', () => {
    const n = normalizeImportPath('\\\\wsl$\\Debian\\home\\u\\m');
    expect(n.distro).toBe('Debian');
    expect(n.value).toBe('/home/u/m');
  });

  it('Windows 路径统一分隔符、保留盘符根', () => {
    expect(normalizeImportPath('D:/models/q').value).toBe('D:\\models\\q');
    expect(normalizeImportPath('D:\\').value).toBe('D:\\');
    expect(normalizeImportPath('\\\\?\\D:\\models\\q').value).toBe('D:\\models\\q');
  });

  it('根路径不被削成空串', () => {
    expect(normalizeImportPath('/').value).toBe('/');
  });
});

describe('canonicalPath', () => {
  it('盘符大写，避免同一模型两条记录', () => {
    expect(canonicalPath('d:\\models\\q')).toBe('D:\\models\\q');
    expect(canonicalPath('D:\\models\\q\\')).toBe('D:\\models\\q');
    expect(canonicalPath('/home/chan/m/')).toBe('/home/chan/m');
  });
});

describe('resolveImportTarget', () => {
  it('目录本身是模型时直接命中，不下潜', () => {
    const dir = tmp();
    makeModel(dir);
    const r = resolveImportTarget(dir, dir);
    expect(r.target?.fsDir).toBe(dir);
    expect(r.target?.descended).toEqual([]);
  });

  it('唯一候选自动进入并记录路径', () => {
    const repo = tmp();
    const snap = path.join(repo, 'snapshots', 'master');
    makeModel(snap);
    const r = resolveImportTarget(repo, repo);
    expect(r.target?.fsDir).toBe(snap);
    expect(r.target?.descended).toEqual(['snapshots', 'master']);
  });

  it('多个模型时不擅自选择，返回候选列表', () => {
    const root = tmp();
    makeModel(path.join(root, 'a'), 'LlamaForCausalLM');
    makeModel(path.join(root, 'b'), 'Qwen2ForCausalLM');
    const r = resolveImportTarget(root, '/models');
    expect(r.target).toBeNull();
    expect(r.candidates).toHaveLength(2);
    const text = formatCandidates(r.candidates, '/models');
    expect(text).toContain('/models/a');
    expect(text).toContain('LlamaForCausalLM');
  });

  it('空目录返回空标记与目录概况', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'readme.txt'), 'x');
    const r = resolveImportTarget(root, root);
    expect(r.target).toBeNull();
    expect(r.candidates).toHaveLength(0);
    expect(r.empty).toBe(false);
    expect(r.sampleEntries).toContain('readme.txt');
  });

  it('adapter 目录也算候选', () => {
    const root = tmp();
    makeModel(path.join(root, 'adapter'), 'Qwen2ForCausalLM', true);
    const r = resolveImportTarget(root, root);
    expect(r.candidates[0]?.isAdapter).toBe(true);
  });
});

describe('suggestName', () => {
  it('snapshots/master 用仓库名', () => {
    expect(suggestName('/m/Qwen--Qwen3.5-0.8B/snapshots/master')).toBe('Qwen--Qwen3.5-0.8B');
  });
  it('HF 缓存 models--org--name 转 org/name', () => {
    expect(suggestName('/h/models--Qwen--Qwen2.5-0.5B/snapshots/abc1234')).toBe('Qwen/Qwen2.5-0.5B');
  });
  it('普通目录用 basename', () => {
    expect(suggestName('/home/chan/models/my-lora')).toBe('my-lora');
  });
});

describe('可训练性判定', () => {
  it('CausalLM + 权重 + tokenizer 判定为可训练', () => {
    const dir = tmp();
    makeModel(dir);
    const info = inspectModelDir(dir);
    expect(info.trainable).toBe(true);
    expect(info.warnings.filter((w) => w.includes('不可训练'))).toHaveLength(0);
  });

  it('统一多模态配置（带 text_config）不阻断，只提示只训文本塔', () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    // 真实 Qwen3.5 的 config 形状：多模态统一配置，视觉塔与文本塔共用一个 config
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        architectures: ['Qwen3_5ForConditionalGeneration'],
        model_type: 'qwen3_5',
        text_config: { hidden_size: 64, num_hidden_layers: 2, vocab_size: 256 },
        vision_config: { depth: 2 },
        image_token_id: 248056,
      }),
    );
    fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(16));
    fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
    const info = inspectModelDir(dir);
    expect(info.modality).toBe('multimodal');
    // transformers 的 AutoModelForCausalLM 会把它映射到文本塔（实测 Qwen3_5ForCausalLM）
    expect(info.trainable).toBe(true);
    expect(info.warnings.filter((w) => w.includes('不可训练'))).toHaveLength(0);
    expect(info.warnings.some((w) => w.includes('只更新文本部分'))).toBe(true);
  });

  it('编码器-解码器结构仍然阻断（不能按 CausalLM 训练）', () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ architectures: ['T5ForConditionalGeneration'], d_model: 512, vocab_size: 32128 }),
    );
    fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(16));
    fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
    const info = inspectModelDir(dir);
    expect(info.trainable).toBe(false);
    const blocked = info.warnings.find((w) => w.includes('不可训练'));
    expect(blocked).toContain('T5ForConditionalGeneration');
  });

  it('视觉到文本架构静态无法分辨，交由训练前探测拦截', () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    // Llava 的真实形状：有 text_config，但 AutoModelForCausalLM 里没有 llava 映射
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        architectures: ['LlavaForConditionalGeneration'],
        model_type: 'llava',
        text_config: { hidden_size: 64 },
        vision_config: { depth: 2 },
      }),
    );
    fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(16));
    fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
    const info = inspectModelDir(dir);
    // 静态规则只保证不误杀；真实能否加载由 probe 用 transformers 回答
    expect(info.trainable).toBe(true);
    expect(info.warnings.some((w) => w.includes('探测'))).toBe(true);
  });

  it('只有 GGUF 权重时拒绝判定为可训练', () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ architectures: ['LlamaForCausalLM'] }));
    fs.writeFileSync(path.join(dir, 'model.gguf'), Buffer.alloc(8));
    fs.writeFileSync(path.join(dir, 'tokenizer.json'), '{}');
    const info = inspectModelDir(dir);
    expect(info.trainable).toBe(false);
    expect(info.quantization).toBe('gguf');
  });

  it('缺 tokenizer 时拒绝判定为可训练', () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ architectures: ['Qwen2ForCausalLM'] }));
    fs.writeFileSync(path.join(dir, 'model.safetensors'), Buffer.alloc(8));
    const info = inspectModelDir(dir);
    expect(info.trainable).toBe(false);
    expect(info.warnings.some((w) => w.includes('tokenizer'))).toBe(true);
  });
});
