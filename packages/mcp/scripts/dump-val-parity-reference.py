#!/usr/bin/env python3
"""Dump reference ONNX logits for val_parity_200.jsonl (run with real v7 weights)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def truncate(ids: list[int], max_len: int, head: int, tail: int) -> list[int]:
    if len(ids) <= max_len:
        return ids
    return ids[:head] + ids[-tail:]


def load_config(model_dir: Path) -> dict:
    for name in ("production_config.json", "router_config.json"):
        p = model_dir / name
        if p.is_file():
            return json.loads(p.read_text(encoding="utf-8"))
    raise SystemExit(f"no config in {model_dir}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", default=os.environ.get("OCTO_ML_MODELS_DIR"))
    ap.add_argument("--tokenizer", default=os.environ.get("OCTO_ML_TOKENIZER_PATH"))
    ap.add_argument("--val-jsonl", required=True, help="Input val rows with a text field")
    ap.add_argument("--out", default="val_parity_200.jsonl")
    args = ap.parse_args()
    if not args.model_dir or not args.tokenizer:
        raise SystemExit("Set --model-dir and --tokenizer (or OCTO_ML_MODELS_DIR / OCTO_ML_TOKENIZER_PATH)")

    cfg = load_config(Path(args.model_dir))
    max_len = int(cfg.get("max_length", cfg.get("max_len", 512)))
    head = int(cfg.get("head_tokens", cfg.get("head_len", 160)))
    tail = int(cfg.get("tail_tokens", cfg.get("tail_len", max_len - head)))

    raw_tok = Tokenizer.from_file(args.tokenizer)
    tok = raw_tok.compile() if hasattr(raw_tok, "compile") else raw_tok
    onnx_path = Path(args.model_dir) / cfg["onnx_file"]
    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 1
    sess_opts.inter_op_num_threads = 1
    sess_opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    sess = ort.InferenceSession(str(onnx_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])
    input_names = set(i.name for i in sess.get_inputs())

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

    with open(args.val_jsonl, encoding="utf-8") as fin, open(args.out, "w", encoding="utf-8") as fout:
        for line in fin:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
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