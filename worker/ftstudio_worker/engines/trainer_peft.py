"""独立训练脚本：PEFT LoRA + 手写训练循环。

为什么不用 transformers.Trainer（实测结论）：
- transformers 5.26 + accelerate 组合下，Trainer 在首步长时间无进展（>80s，GPU 却在跑）
- 指标发射与检查点时机需要完全可控，不能被框架内部的 logging/save 策略牵着走

为什么是独立进程：
- 训练运行在目标环境（WSL 内的 venv），解释器与 Worker 可能不同
- 训练崩溃/被杀不会带走 Worker，引擎版本差异被隔离在这层

协议：向 stdout 打印 `[FT-METRIC] {json}` 与 `[FT-INFO] {json}`，其余输出原样透传。
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
from typing import Any


def log_metric(payload: dict[str, Any]) -> None:
    print("[FT-METRIC] " + json.dumps(payload, ensure_ascii=False), flush=True)


def log_info(payload: dict[str, Any]) -> None:
    print("[FT-INFO] " + json.dumps(payload, ensure_ascii=False), flush=True)


def load_samples(path: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                items.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return items


def render_text(sample: dict[str, Any]) -> str:
    if isinstance(sample.get("conversations"), list):
        parts: list[str] = []
        for turn in sample["conversations"]:
            if not isinstance(turn, dict):
                continue
            role = str(turn.get("from") or turn.get("role") or "human")
            value = str(turn.get("value") or turn.get("content") or "")
            if role == "system":
                parts.append(value)
            else:
                label = "Response" if role in ("gpt", "assistant") else "Instruction"
                parts.append(f"### {label}:\n{value}")
        return "\n\n".join(parts)
    instruction = str(sample.get("instruction") or sample.get("question") or "")
    extra = str(sample.get("input") or "")
    output = str(sample.get("output") or sample.get("answer") or "")
    user = f"{instruction}\n{extra}".strip() if extra else instruction
    return f"### Instruction:\n{user}\n\n### Response:\n{output}"


def main(argv: list[str]) -> int:
    # 离线优先：transformers 5.x 会尝试从 HF 拉取 kernels（如 kernels-community/rotary），
    # 网络不可达时会在首次前向长时间阻塞后抛错。本地训练不应该依赖外网。
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    # 关闭 transformers 5.x 的 hub kernels：from_pretrained 默认 use_kernels=True，
    # 会在加载过程中解析并拉取预编译 kernel（如 kernels-community/fla）；离线环境下这一步
    # 直接抛 ValueError，等加载后再 set_use_kernels(False) 已经来不及。
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("USE_HUB_KERNELS", "0")

    if not argv:
        print("usage: trainer_peft.py <config.json>", file=sys.stderr)
        return 2
    with open(argv[0], "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    try:
        import torch
        from peft import LoraConfig, PeftModel, get_peft_model, prepare_model_for_kbit_training
        from transformers import AutoModelForCausalLM, AutoTokenizer
    except Exception as exc:
        log_info({"stage": "import_failed", "error": f"{type(exc).__name__}: {exc}"})
        return 3

    dtype_map = {"bfloat16": torch.bfloat16, "float16": torch.float16, "float32": torch.float32}
    torch_dtype = dtype_map.get(str(cfg.get("dtype") or "bfloat16"), torch.bfloat16)
    cuda = torch.cuda.is_available()
    device = "cuda" if cuda else "cpu"
    if not cuda and torch_dtype is torch.float16:
        torch_dtype = torch.float32

    model_path = cfg["model_path"]
    max_len = int(cfg.get("max_seq_len") or 128)
    log_info(
        {
            "stage": "start",
            "model": model_path,
            "cuda": cuda,
            "device": torch.cuda.get_device_name(0) if cuda else "cpu",
        }
    )

    tokenizer = AutoTokenizer.from_pretrained(model_path, trust_remote_code=False)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    if tokenizer.pad_token is None:
        log_info({"stage": "failed", "error": "tokenizer 缺少 pad_token 与 eos_token"})
        return 4
    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else 0

    # ---------- 数据：自己 pad 到定长，labels 用 -100 屏蔽补位 ----------
    def build(path: str) -> list[dict[str, list[int]]]:
        texts = [render_text(s) for s in load_samples(path)]
        enc = tokenizer(texts, truncation=True, max_length=max_len, padding=False)
        rows: list[dict[str, list[int]]] = []
        for ids in enc["input_ids"]:
            if not ids:
                continue
            pad = max_len - len(ids)
            rows.append(
                {
                    "input_ids": list(ids) + [pad_id] * pad,
                    "attention_mask": [1] * len(ids) + [0] * pad,
                    "labels": list(ids) + [-100] * pad,
                }
            )
        log_info({"stage": "dataset", "file": os.path.basename(path), "samples": len(rows), "max_len": max_len})
        return rows

    train_rows = build(cfg["train_file"])
    if not train_rows:
        log_info({"stage": "failed", "error": "训练集为空"})
        return 5
    eval_rows: list[dict[str, list[int]]] = []
    if cfg.get("eval_file") and os.path.exists(cfg["eval_file"]):
        eval_rows = build(cfg["eval_file"])

    # ---------- 模型 + LoRA ----------
    log_info({"stage": "load_model"})
    # ---------- QLoRA：4bit 量化加载 ----------
    # 4bit 权重只能驻留 GPU；量化后基座不可训练，LoRA 必须在 prepare_model_for_kbit_training 之后注入。
    quant_cfg = cfg.get("quant") if cfg.get("method") == "qlora" else None
    use_4bit = isinstance(quant_cfg, dict) and bool(quant_cfg)
    load_kwargs: dict[str, Any] = {"trust_remote_code": False, "low_cpu_mem_usage": True}
    if use_4bit:
        if not cuda:
            log_info({"stage": "failed", "error": "QLoRA 需要 CUDA：4bit 计算无法在 CPU 上进行"})
            return 9
        try:
            from transformers import BitsAndBytesConfig
        except Exception as exc:
            log_info({"stage": "failed", "error": f"transformers 未提供 BitsAndBytesConfig: {exc}"})
            return 9
        compute_name = str(quant_cfg.get("computeDtype") or "bfloat16")
        compute_dtype = getattr(torch, compute_name, torch.bfloat16)
        try:
            load_kwargs["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type=str(quant_cfg.get("quantType") or "nf4"),
                bnb_4bit_use_double_quant=bool(quant_cfg.get("doubleQuant", True)),
                bnb_4bit_compute_dtype=compute_dtype,
            )
        except Exception as exc:
            log_info(
                {
                    "stage": "failed",
                    "error": f"bitsandbytes 不可用（未安装，或与当前 torch/CUDA 版本不匹配）: {exc}",
                }
            )
            return 9
        # device_map 交给 bnb：量化层必须落在 GPU，再调用 .to(cuda) 会报错
        load_kwargs["device_map"] = {"": 0}
        log_info(
            {
                "stage": "quant_config",
                "method": "qlora",
                "quant_type": str(quant_cfg.get("quantType") or "nf4"),
                "double_quant": bool(quant_cfg.get("doubleQuant", True)),
                "compute_dtype": compute_name,
            }
        )

    try:
        model = AutoModelForCausalLM.from_pretrained(model_path, dtype=torch_dtype, **load_kwargs)
    except TypeError:
        model = AutoModelForCausalLM.from_pretrained(model_path, torch_dtype=torch_dtype, **load_kwargs)
    # 兜底：真正的关闭靠文件顶部的 USE_HUB_KERNELS=0（加载前生效）。
    # 这里再调一次是为了覆盖「外部直接调用本模块、没走我们环境变量」的场景。
    try:
        if hasattr(model, "set_use_kernels"):
            model.set_use_kernels(False)
        if hasattr(model.config, "use_kernels"):
            model.config.use_kernels = False
        log_info({"stage": "kernels_disabled"})
    except Exception as exc:
        log_info({"stage": "kernels_disable_failed", "error": str(exc)})

    if use_4bit:
        try:
            model = prepare_model_for_kbit_training(
                model, use_gradient_checkpointing=bool(cfg.get("grad_checkpoint"))
            )
            if hasattr(model, "enable_input_require_grads"):
                model.enable_input_require_grads()
            log_info({"stage": "kbit_prepared"})
        except Exception as exc:
            log_info({"stage": "failed", "error": f"prepare_model_for_kbit_training 失败: {exc}"})
            return 9
    else:
        model.to(device)

    if cfg.get("grad_checkpoint") and hasattr(model, "gradient_checkpointing_enable"):
        # 4bit + 梯度检查点必须 use_reentrant=False，否则反传会因缺少输入梯度报错
        try:
            model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
        except TypeError:
            model.gradient_checkpointing_enable()
        if hasattr(model.config, "use_cache"):
            model.config.use_cache = False

    lora = cfg.get("lora") or {}
    resume_from = cfg.get("resume_from")
    if resume_from and os.path.isdir(resume_from):
        log_info({"stage": "resume", "from": resume_from})
        try:
            model = PeftModel.from_pretrained(model, resume_from, is_trainable=True)
        except Exception as exc:
            log_info({"stage": "resume_failed", "error": f"{type(exc).__name__}: {exc}"})
            return 8
    else:
        try:
            model = get_peft_model(
                model,
                LoraConfig(
                    r=int(lora.get("rank") or 8),
                    lora_alpha=int(lora.get("alpha") or 16),
                    lora_dropout=float(lora.get("dropout") or 0.05),
                    target_modules=list(lora.get("target_modules") or ["q_proj", "v_proj"]),
                    bias=str(lora.get("bias") or "none"),
                    task_type="CAUSAL_LM",
                ),
            )
        except ValueError as exc:
            log_info({"stage": "failed", "error": f"LoRA 目标模块不匹配: {exc}"})
            return 6

    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    total = sum(p.numel() for p in model.parameters())
    log_info({"stage": "lora", "trainable": trainable, "total": total, "ratio": round(trainable / max(1, total), 6)})

    # ---------- 手写训练循环 ----------
    epochs = float(cfg.get("epochs") or 1)
    batch = max(1, int(cfg.get("batch_size") or 1))
    accum = max(1, int(cfg.get("grad_accum") or 1))
    base_lr = float(cfg.get("learning_rate") or 2e-4)
    wd = float(cfg.get("weight_decay") or 0.0)
    warmup_ratio = float(cfg.get("warmup_ratio") or 0.0)
    save_steps = max(1, int(cfg.get("save_steps") or 20))
    eval_steps = max(1, int(cfg.get("eval_steps") or save_steps))
    seed = int(cfg.get("seed") or 42)
    output_dir = cfg["output_dir"]
    os.makedirs(output_dir, exist_ok=True)

    params = [p for p in model.parameters() if p.requires_grad]
    if not params:
        log_info({"stage": "failed", "error": "没有可训练参数（LoRA 注入失败）"})
        return 7
    optimizer = torch.optim.AdamW(params, lr=base_lr, weight_decay=wd)

    def evaluate(step: int) -> None:
        """在验证集上算真实 loss；关闭梯度，不改变模型状态。"""
        if not eval_rows:
            return
        model.eval()
        total = 0.0
        count = 0
        with torch.no_grad():
            for start in range(0, len(eval_rows), batch):
                rows = eval_rows[start : start + batch]
                if not rows:
                    continue
                input_ids = torch.tensor([r["input_ids"] for r in rows], dtype=torch.long, device=device)
                attention = torch.tensor([r["attention_mask"] for r in rows], dtype=torch.long, device=device)
                labels = torch.tensor([r["labels"] for r in rows], dtype=torch.long, device=device)
                with torch.autocast(device_type="cuda", dtype=torch_dtype, enabled=cuda):
                    out = model(input_ids=input_ids, attention_mask=attention, labels=labels)
                total += float(out.loss.detach()) * len(rows)
                count += len(rows)
        model.train()
        if count > 0:
            log_metric({"step": step, "eval_loss": round(total / count, 6), "samples": count})

    steps_per_epoch = max(1, math.ceil(len(train_rows) / (batch * accum)))
    total_steps = max(1, int(steps_per_epoch * math.ceil(epochs)))
    warmup_steps = int(round(total_steps * warmup_ratio))

    def lr_at(step: int) -> float:
        if warmup_steps > 0 and step < warmup_steps:
            return base_lr * (step + 1) / warmup_steps
        progress = (step - warmup_steps) / max(1, total_steps - warmup_steps)
        progress = min(1.0, max(0.0, progress))
        return base_lr * (0.5 * (1.0 + math.cos(math.pi * progress)))

    log_info(
        {
            "stage": "train_start",
            "steps": total_steps,
            "samples": len(train_rows),
            "batch": batch,
            "accum": accum,
            "device": device,
        }
    )
    log_metric({"step": 0, "total_steps": total_steps})

    model.train()
    global_step = 0
    started = time.time()
    acc_loss = 0.0
    acc_count = 0
    torch.manual_seed(seed)

    for epoch in range(math.ceil(epochs)):
        order = torch.randperm(len(train_rows)).tolist()
        for start_idx in range(0, len(order), batch):
            idx = order[start_idx : start_idx + batch]
            if not idx:
                continue
            rows = [train_rows[i] for i in idx]
            input_ids = torch.tensor([r["input_ids"] for r in rows], dtype=torch.long, device=device)
            attention = torch.tensor([r["attention_mask"] for r in rows], dtype=torch.long, device=device)
            labels = torch.tensor([r["labels"] for r in rows], dtype=torch.long, device=device)

            with torch.autocast(device_type="cuda", dtype=torch_dtype, enabled=cuda):
                outputs = model(input_ids=input_ids, attention_mask=attention, labels=labels)
                loss = outputs.loss / accum
            loss.backward()

            acc_loss += float(outputs.loss.detach())
            acc_count += 1

            if acc_count >= accum:
                current_lr = lr_at(global_step)
                for group in optimizer.param_groups:
                    group["lr"] = current_lr
                torch.nn.utils.clip_grad_norm_(params, 1.0)
                optimizer.step()
                optimizer.zero_grad(set_to_none=True)
                global_step += 1

                payload: dict[str, Any] = {
                    "step": global_step,
                    "loss": round(acc_loss / acc_count, 6),
                    "lr": current_lr,
                    "epoch": round(epoch + (start_idx + len(idx)) / max(1, len(order)), 3),
                    "elapsed": round(time.time() - started, 1),
                }
                if cuda:
                    payload["gpu_mem_mb"] = round(torch.cuda.max_memory_allocated() / 1024**2)
                log_metric(payload)
                acc_loss = 0.0
                acc_count = 0

                if global_step % eval_steps == 0:
                    evaluate(global_step)

                if global_step % save_steps == 0:
                    ckpt = os.path.join(output_dir, f"checkpoint-{global_step}")
                    os.makedirs(ckpt, exist_ok=True)
                    model.save_pretrained(ckpt)
                    tokenizer.save_pretrained(ckpt)
                    log_info({"stage": "checkpoint", "step": global_step, "path": ckpt})

            if global_step >= total_steps:
                break
        if global_step >= total_steps:
            break

    if eval_rows and global_step % eval_steps != 0:
        evaluate(global_step)
    log_info({"stage": "train_done", "steps": global_step, "elapsed": round(time.time() - started, 1)})

    adapter_dir = os.path.join(output_dir, "adapter")
    os.makedirs(adapter_dir, exist_ok=True)
    model.save_pretrained(adapter_dir)
    tokenizer.save_pretrained(adapter_dir)
    log_info({"stage": "saved", "adapter": adapter_dir})
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
