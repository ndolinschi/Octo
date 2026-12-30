#!/usr/bin/env python3
"""Dump reference ONNX logits for val_parity_200.jsonl (run with real v7 weights)."""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import os
import platform
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

SCRIPT_DIR = Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR.parent / "src" / "data"


def truncate(ids: list[int], max_len: int, head: int, tail: int) -> list[int]:
    if len(ids) <= max_len:
        return ids
    return ids[:head] + ids[-tail:]


def deep_merge(base: dict, patch: dict) -> dict:
    out = dict(base)
    for key, patch_val in patch.items():
        base_val = out.get(key)
        if isinstance(base_val, dict) and isinstance(patch_val, dict):
            out[key] = deep_merge(base_val, patch_val)
        else:
            out[key] = patch_val
    return out


def bundled_base_for_patch(patch: dict) -> dict:
    version = str(patch.get("version", "v7"))
    if version == "v8":
        name = "production_config_v8.json"
    elif version in ("v9a", "v9b"):
        name = "router_config_v9a.json"
    else:
        name = "production_config_v7.json"
    return json.loads((DATA_DIR / name).read_text(encoding="utf-8"))


def load_config(model_dir: Path) -> dict:
    model_dir = model_dir.resolve()
    base: dict | None = None
    for name in ("production_config.json", "router_config.json"):
        p = model_dir / name
        if p.is_file():
            base = json.loads(p.read_text(encoding="utf-8"))
            break
    patch_path = model_dir / "config_patch.json"
    patch = json.loads(patch_path.read_text(encoding="utf-8")) if patch_path.is_file() else {}
    if base is None:
        if not patch_path.is_file():
            raise SystemExit(f"no config in {model_dir}")
        base = bundled_base_for_patch(patch)
    return deep_merge(base, patch)


def default_tokenizer_path(model_dir: Path) -> str | None:
    for rel in ("tokenizer/tokenizer.json", "tokenizer.json"):
        candidate = model_dir / rel
        if candidate.is_file():
            return str(candidate)
    return None


def collect_env_meta(sess_opts: ort.SessionOptions) -> dict:
    meta: dict = {
        "_parity_meta": True,
        "onnxruntime": ort.__version__,
        "platform": platform.platform(),
        "python": platform.python_version(),
        "session_options": {
            "intra_op_num_threads": sess_opts.intra_op_num_threads,
            "inter_op_num_threads": sess_opts.inter_op_num_threads,
            "execution_mode": str(sess_opts.execution_mode),
            "graph_optimization_level": str(sess_opts.graph_optimization_level),
            "enable_cpu_mem_arena": sess_opts.enable_cpu_mem_arena,
            "enable_mem_pattern": sess_opts.enable_mem_pattern,
            "x64quantprecision": "1",
        },
    }
    try:
        meta["tokenizers"] = importlib.metadata.version("tokenizers")
    except importlib.metadata.PackageNotFoundError:
        meta["tokenizers"] = "unknown"
    cpuinfo = Path("/proc/cpuinfo")
    if cpuinfo.is_file():
        model_name = ""
        flags: list[str] = []
        for line in cpuinfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("model name") and not model_name:
                model_name = line.split(":", 1)[-1].strip()
            if line.startswith("flags") and not flags:
                flags = line.split(":", 1)[-1].strip().split()
                break
        if model_name:
            meta["cpu_model"] = model_name
        if flags:
            meta["cpu_flags"] = flags
    return meta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", default=os.environ.get("OCTO_ML_MODELS_DIR"))
    ap.add_argument("--tokenizer", default=os.environ.get("OCTO_ML_TOKENIZER_PATH"))
    ap.add_argument("--val-jsonl", required=True, help="Input val rows with a text field")
    ap.add_argument("--out", default="val_parity_200.jsonl")
    args = ap.parse_args()
    if not args.model_dir:
        raise SystemExit("Set --model-dir or OCTO_ML_MODELS_DIR")
    model_dir = Path(args.model_dir)
    tokenizer = args.tokenizer or default_tokenizer_path(model_dir)
    if not tokenizer:
        raise SystemExit("Set --tokenizer, OCTO_ML_TOKENIZER_PATH, or tokenizer/tokenizer.json under model-dir")

    cfg = load_config(model_dir)
    max_len = int(cfg.get("max_length", cfg.get("max_len", 512)))
    head = int(cfg.get("head_tokens", cfg.get("head_len", 160)))
    tail = int(cfg.get("tail_tokens", cfg.get("tail_len", max_len - head)))

    raw_tok = Tokenizer.from_file(tokenizer)
    tok = raw_tok.compile() if hasattr(raw_tok, "compile") else raw_tok
    onnx_path = model_dir / cfg["onnx_file"]
    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 1
    sess_opts.inter_op_num_threads = 1
    sess_opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    sess_opts.enable_cpu_mem_arena = True
    sess_opts.enable_mem_pattern = False
    sess_opts.add_session_config_entry("session.x64quantprecision", "1")
    sess = ort.InferenceSession(str(onnx_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])
    input_names = {i.name for i in sess.get_inputs()}

    def tier_at_q97(tl, dp, temps, effort_idx, tau_low, tau_mid):
        import math

        def sigmoid(x):
            x = max(-30, min(30, x))
            return 1 / (1 + math.exp(-x))

        p_sig = [sigmoid(tl[i] / temps[i]) for i in range(3)]
        p_from_d = [
            p_sig[0],
            min(1, max(0, p_sig[0] + dp[0])),
            min(1, max(0, p_sig[0] + dp[0] + dp[1])),
        ]
        probs = [0.5 * p_sig[i] + 0.5 * p_from_d[i] for i in range(3)]
        if probs[0] >= tau_low:
            return 1 if effort_idx == 2 else 0
        if probs[1] >= tau_mid:
            return 1
        return 2

    presets = cfg.get("presets") or {}
    q97 = presets.get("quality_q97", {"tau_low": 0.77, "tau_mid": 0.58})
    temps = cfg.get("temperatures", [1, 1, 1])
    meta = collect_env_meta(sess_opts)

    with open(args.val_jsonl, encoding="utf-8") as fin, open(args.out, "w", encoding="utf-8") as fout:
        fout.write(json.dumps(meta, ensure_ascii=False) + "\n")
        for line in fin:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row.get("_parity_meta") or row.get("__parity_meta__"):
                continue
            text = row.get("text") or row.get("prompt") or row.get("input")
            if not text:
                raise SystemExit("val row missing text/prompt/input")
            ids = truncate(list(tok.encode(text).ids), max_len, head, tail)
            feeds = {
                "input_ids": np.array([ids], dtype=np.int64),
                "attention_mask": np.ones((1, len(ids)), dtype=np.int64),
            }
            if "token_type_ids" in input_names:
                feeds["token_type_ids"] = np.zeros((1, len(ids)), dtype=np.int64)
            outs = sess.run(None, feeds)
            tl = outs[0][0].tolist()
            dp = outs[1][0].tolist()
            el = outs[2][0].tolist()
            eml = outs[3][0].tolist() if len(outs) >= 4 else [0, 0, 0]
            effort_idx = int(np.argmax(el))
            tier = tier_at_q97(tl, dp, temps, effort_idx, q97["tau_low"], q97["tau_mid"])
            fout.write(
                json.dumps(
                    {
                        "text": text,
                        "tl": tl,
                        "dp": dp,
                        "el": el,
                        "eml": eml,
                        "tier_q97": tier,
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )

    print(f"Wrote {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()