import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateParams, inspectModelDir } from './inspect.js';
import { FtError } from '@ft/protocol';

let dir: string;

function makeModel(name: string, config: Record<string, unknown>, files: Record<string, string | Buffer> = {}): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config), 'utf8');
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-model-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('模型目录识别', () => {
  it('识别 base 模型并从索引读取精确参数量', () => {
    const root = makeModel(
      'qwen',
      {
        architectures: ['Qwen2ForCausalLM'],
        hidden_size: 3584,
        num_hidden_layers: 28,
        vocab_size: 152064,
        intermediate_size: 18944,
        torch_dtype: 'bfloat16',
      },
      {
        'model-00001-of-00002.safetensors': Buffer.alloc(1024),
        'model-00002-of-00002.safetensors': Buffer.alloc(1024),
        'model.safetensors.index.json': JSON.stringify({
          metadata: { total_size: 15_000_000_000 },
          weight_map: { 'a': 'model-00001-of-00002.safetensors' },
        }),
        'tokenizer.json': '{}',
        'tokenizer_config.json': '{}',
      },
    );
    const info = inspectModelDir(root);
    expect(info.kind).toBe('base');
    expect(info.architecture).toBe('Qwen2ForCausalLM');
    expect(info.paramsSource).toBe('index');
    // 15e9 字节 / 2（bf16）= 7.5e9 参数
    expect(info.paramsCount).toBe(7_500_000_000);
    expect(info.tokenizerFiles).toContain('tokenizer.json');
    expect(info.weightFiles).toHaveLength(2);
    expect(info.dtype).toBe('bfloat16');
  });

  it('无索引时按结构估算并标注来源', () => {
    const root = makeModel(
      'tiny',
      { architectures: ['LlamaForCausalLM'], hidden_size: 512, num_hidden_layers: 8, vocab_size: 32000 },
      { 'model.safetensors': Buffer.alloc(16), 'tokenizer.json': '{}' },
    );
    const info = inspectModelDir(root);
    expect(info.paramsSource).toBe('config-estimate');
    expect(info.paramsCount).toBeGreaterThan(0);
    expect(info.kind).toBe('base');
  });

  it('识别 LoRA adapter 并读取 r/alpha/基座', () => {
    const root = makeModel(
      'adapter',
      { architectures: ['LlamaForCausalLM'] },
      {
        'adapter_config.json': JSON.stringify({
          r: 16,
          lora_alpha: 32,
          target_modules: ['q_proj', 'v_proj'],
          base_model_name_or_path: 'Qwen/Qwen2-7B',
        }),
        'adapter_model.safetensors': Buffer.alloc(8),
      },
    );
    const info = inspectModelDir(root);
    expect(info.kind).toBe('lora_adapter');
    expect(info.adapter).toEqual({ r: 16, alpha: 32, targetModules: ['q_proj', 'v_proj'], baseModel: 'Qwen/Qwen2-7B' });
    expect(info.warnings.some((w) => w.includes('tokenizer'))).toBe(true);
  });

  it('识别量化配置', () => {
    const root = makeModel(
      'quant',
      {
        architectures: ['LlamaForCausalLM'],
        hidden_size: 4096,
        num_hidden_layers: 32,
        vocab_size: 128256,
        quantization_config: { quant_method: 'bitsandbytes', bits: 4 },
      },
      { 'model.safetensors': Buffer.alloc(16), 'tokenizer.json': '{}' },
    );
    const info = inspectModelDir(root);
    expect(info.kind).toBe('quantized');
    expect(info.quantization).toBe('bitsandbytes-4bit');
    expect(info.hasQuantizationConfig).toBe(true);
  });

  it('缺少 config.json 直接拒绝（不猜测）', () => {
    const root = path.join(dir, 'broken');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'model.safetensors'), Buffer.alloc(8));
    expect(() => inspectModelDir(root)).toThrow(FtError);
  });

  it('有配置但无权重也拒绝', () => {
    const root = makeModel('no-weights', { architectures: ['LlamaForCausalLM'] }, { 'tokenizer.json': '{}' });
    expect(() => inspectModelDir(root)).toThrow(/未找到权重文件/);
  });

  it('不存在的路径报错', () => {
    expect(() => inspectModelDir(path.join(dir, 'nope'))).toThrow(/目录不存在/);
  });
});

describe('参数量估算', () => {
  it('缺关键字段时返回 null 而不是编造数字', () => {
    expect(estimateParams({ hiddenSize: null, numLayers: 12, vocabSize: 1000, intermediateSize: null, tieWordEmbeddings: false })).toBeNull();
  });

  it('同结构下参数量随层数线性增长', () => {
    const a = estimateParams({ hiddenSize: 1024, numLayers: 12, vocabSize: 32000, intermediateSize: 4096, tieWordEmbeddings: false });
    const b = estimateParams({ hiddenSize: 1024, numLayers: 24, vocabSize: 32000, intermediateSize: 4096, tieWordEmbeddings: false });
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b! - a!).toBeGreaterThan(a! * 0.4);
  });
});

describe('双路径与 adapter 目录', () => {
  it('fsDir 与 runtime 路径不同时，path 保留 runtime 视角', () => {
    const root = makeModel('fsdir-case', {
      architectures: ['Qwen2ForCausalLM'], hidden_size: 64, num_hidden_layers: 2,
      vocab_size: 256, intermediate_size: 128,
    }, { 'model.safetensors': Buffer.alloc(64), 'tokenizer.json': '{}' });
    const x = inspectModelDir('/home/chan/models/tiny', root);
    expect(x.path).toBe('/home/chan/models/tiny');
    expect(x.kind).toBe('base');
  });

  it('无 config.json 但有 adapter_config.json 时识别为 adapter', () => {
    const root = path.join(dir, 'bare-adapter');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'adapter_config.json'), JSON.stringify({
      r: 8, lora_alpha: 16, target_modules: ['q_proj'], base_model_name_or_path: 'Qwen/Qwen3.5-0.8B',
    }));
    fs.writeFileSync(path.join(root, 'adapter_model.safetensors'), Buffer.alloc(32));
    const x = inspectModelDir(root);
    expect(x.kind).toBe('lora_adapter');
    expect(x.adapter?.r).toBe(8);
  });
});

describe('ModelScope 快照目录与多模态配置', () => {
  it('指向仓库级目录时自动下潜到 snapshots/master', () => {
    const repo = path.join(dir, 'Qwen--MS--demo');
    const snap = path.join(repo, 'snapshots', 'master');
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'config.json'), JSON.stringify({ architectures: ['Qwen2ForCausalLM'], hidden_size: 64 }));
    fs.writeFileSync(path.join(snap, 'model.safetensors'), Buffer.alloc(8));
    fs.writeFileSync(path.join(snap, 'tokenizer.json'), '{}');

    const info = inspectModelDir(repo);
    // 存下来的必须是真正含 config.json 的那层，否则训练时 from_pretrained 会失败
    expect(info.path).toBe(snap);
    expect(info.name).toBe('Qwen--MS--demo');
    expect(info.architecture).toBe('Qwen2ForCausalLM');
    expect(info.warnings.some((w) => w.includes('snapshots'))).toBe(true);
  });

  it('结构参数在 text_config 下时也能读出（多模态模型）', () => {
    const root = path.join(dir, 'ms-vl');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
      architectures: ['Qwen3_5ForConditionalGeneration'],
      model_type: 'qwen3_5',
      text_config: { hidden_size: 1024, num_hidden_layers: 24, vocab_size: 248320, intermediate_size: 3584, dtype: 'bfloat16' },
    }));
    fs.writeFileSync(path.join(root, 'model.safetensors'), Buffer.alloc(8));
    fs.writeFileSync(path.join(root, 'tokenizer.json'), '{}');

    const info = inspectModelDir(root);
    expect(info.hiddenSize).toBe(1024);
    expect(info.numLayers).toBe(24);
    expect(info.vocabSize).toBe(248320);
    expect(info.dtype).toBe('bfloat16');
    expect(info.warnings.some((w) => w.includes('text_config'))).toBe(true);
  });
});
