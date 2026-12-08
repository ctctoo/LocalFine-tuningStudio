"""生成一个可真实训练的 tiny 模型：真 BPE tokenizer + 匹配词表的 Llama 结构。

用途：本机无法访问 Hugging Face，无法下载真实权重；
但端到端闭环必须用**真实 tokenizer**（否则 tokenize 步骤无法通过），
因此在自有数据集上训练一个小词表 BPE，再构造参数匹配的随机初始化模型。
这不是"假训练"——模型权重是真实的（随机初始化后经真实梯度更新），
只是语义能力无意义。
"""
from __future__ import annotations

import json
import os
import sys

DATA = sys.argv[1] if len(sys.argv) > 1 else "/mnt/d/devHub/LocalFine-tuningStudio/.runtime-test/fixtures/tutorial-alpaca.jsonl"
OUT = sys.argv[2] if len(sys.argv) > 2 else "/mnt/d/devHub/LocalFine-tuningStudio/.runtime-test/fixtures/tiny-llm"
VOCAB = int(sys.argv[3]) if len(sys.argv) > 3 else 512

os.makedirs(OUT, exist_ok=True)

# 1) 收集语料
texts = []
with open(DATA, "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if not line:
            continue
        sample = json.loads(line)
        texts.append((sample.get("instruction") or "") + "\n" + (sample.get("output") or ""))
print(f"[gen] corpus lines={len(texts)}")

# 2) 训练 BPE tokenizer
from tokenizers import Tokenizer, models, pre_tokenizers, trainers, decoders

tok = Tokenizer(models.BPE(unk_token="<unk>"))
tok.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
tok.decoder = decoders.ByteLevel()
trainer = trainers.BpeTrainer(
    vocab_size=VOCAB,
    min_frequency=1,
    show_progress=False,
    special_tokens=["<unk>", "<s>", "</s>", "<pad>"],
    initial_alphabet=pre_tokenizers.ByteLevel.alphabet(),
)
tok.train_from_iterator(texts, trainer=trainer)
actual_vocab = tok.get_vocab_size()
print(f"[gen] tokenizer vocab={actual_vocab}")

from transformers import PreTrainedTokenizerFast

fast = PreTrainedTokenizerFast(
    tokenizer_object=tok,
    unk_token="<unk>",
    bos_token="<s>",
    eos_token="</s>",
    pad_token="<pad>",
)
fast.save_pretrained(OUT)
print("[gen] tokenizer saved")

# 3) 构造结构匹配的 Llama 模型
import torch
from transformers import LlamaConfig, LlamaForCausalLM

config = LlamaConfig(
    vocab_size=actual_vocab,
    hidden_size=64,
    intermediate_size=176,
    num_hidden_layers=2,
    num_attention_heads=4,
    num_key_value_heads=2,
    max_position_embeddings=256,
    tie_word_embeddings=False,
    torch_dtype="bfloat16",
)
model = LlamaForCausalLM(config)
params = sum(p.numel() for p in model.parameters())
print(f"[gen] model params={params}")

# 4) 验证 tokenizer 能往返
probe = "LoRA 通过低秩分解降低可训练参数量。"
ids = fast(probe, return_tensors="pt")["input_ids"]
print(f"[gen] roundtrip tokens={ids.shape[-1]} decode={fast.decode(ids[0])[:40]!r}")

model.save_pretrained(OUT, safe_serialization=True)
print(f"[gen] model saved to {OUT}")
print(json.dumps({"out": OUT, "vocab": actual_vocab, "params": params}))
