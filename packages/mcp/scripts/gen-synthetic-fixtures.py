#!/usr/bin/env python3
"""Generate tiny synthetic ONNX + tokenizer fixtures for @octo/mcp CI tests."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper

ROOT = Path(__file__).resolve().parent.parent / "test" / "fixtures" / "synthetic"
ROOT.mkdir(parents=True, exist_ok=True)

TOKENIZER = {
    "version": "1.0",
    "truncation": None,
    "padding": None,
    "added_tokens": [
        {"id": 0, "content": "[PAD]", "single_word": False, "lstrip": False, "rstrip": False, "normalized": False, "special": True},
        {"id": 1, "content": "[UNK]", "single_word": False, "lstrip": False, "rstrip": False, "normalized": False, "special": True},
        {"id": 2, "content": "[CLS]", "single_word": False, "lstrip": False, "rstrip": False, "normalized": False, "special": True},
        {"id": 3, "content": "[SEP]", "single_word": False, "lstrip": False, "rstrip": False, "normalized": False, "special": True},
    ],
    "normalizer": {"type": "BertNormalizer", "clean_text": True, "handle_chinese_chars": True, "strip_accents": None, "lowercase": True},
    "pre_tokenizer": {"type": "Whitespace"},
    "post_processor": {
        "type": "TemplateProcessing",
        "single": [
            {"SpecialToken": {"id": "[CLS]", "type_id": 0}},
            {"Sequence": {"id": "A", "type_id": 0}},
            {"SpecialToken": {"id": "[SEP]", "type_id": 0}},
        ],
        "pair": [
            {"SpecialToken": {"id": "[CLS]", "type_id": 0}},
            {"Sequence": {"id": "A", "type_id": 0}},
            {"SpecialToken": {"id": "[SEP]", "type_id": 0}},
            {"Sequence": {"id": "B", "type_id": 1}},
            {"SpecialToken": {"id": "[SEP]", "type_id": 1}},
        ],
        "special_tokens": {
            "[CLS]": {"id": "[CLS]", "ids": [2], "tokens": ["[CLS]"]},
            "[SEP]": {"id": "[SEP]", "ids": [3], "tokens": ["[SEP]"]},
        },
    },
    "decoder": {"type": "WordPiece", "prefix": "##", "cleanup": True},
    "model": {
        "type": "WordPiece",
        "unk_token": "[UNK]",
        "continuing_subword_prefix": "##",
        "max_input_chars_per_word": 100,
        "vocab": {
            "[PAD]": 0,
            "[UNK]": 1,
            "[CLS]": 2,
            "[SEP]": 3,
            "hello": 4,
            "world": 5,
            "test": 6,
            "octo": 7,
            "route": 8,
        },
    },
}

# Outputs = f(sum(input_ids)): deterministic, differs from SHA fallback
def build_model() -> onnx.ModelProto:
    seq = helper.make_tensor_value_info("input_ids", TensorProto.INT64, ["batch", "seq"])
    mask = helper.make_tensor_value_info("attention_mask", TensorProto.INT64, ["batch", "seq"])
    ttype = helper.make_tensor_value_info("token_type_ids", TensorProto.INT64, ["batch", "seq"])
    tl = helper.make_tensor_value_info("tl", TensorProto.FLOAT, ["batch", 3])
    dp = helper.make_tensor_value_info("dp", TensorProto.FLOAT, ["batch", 2])
    el = helper.make_tensor_value_info("el", TensorProto.FLOAT, ["batch", 3])
    eml = helper.make_tensor_value_info("eml", TensorProto.FLOAT, ["batch", 3])

    # Cast sum to float, split via Slice constants (simplified: Identity with computed weights impossible in pure ONNX without ops)
    # Use ReduceSum -> 4 Unsqueeze + MatMul with constant weight matrices
    sum_out = helper.make_node("ReduceSum", ["input_ids"], ["sum_scalar"], axes=[1], keepdims=1)
    cast = helper.make_node("Cast", ["sum_scalar"], ["sum_f"], to=TensorProto.FLOAT)

    w_tl = helper.make_tensor("w_tl", TensorProto.FLOAT, [1, 3], [0.11, 0.07, 0.05])
    w_dp = helper.make_tensor("w_dp", TensorProto.FLOAT, [1, 2], [0.03, 0.02])
    w_el = helper.make_tensor("w_el", TensorProto.FLOAT, [1, 3], [0.09, 0.06, 0.04])
    w_em = helper.make_tensor("w_em", TensorProto.FLOAT, [1, 3], [0.08, 0.05, 0.03])
    b_tl = helper.make_tensor("b_tl", TensorProto.FLOAT, [3], [0.1, -0.2, 0.3])
    b_dp = helper.make_tensor("b_dp", TensorProto.FLOAT, [2], [0.05, -0.1])
    b_el = helper.make_tensor("b_el", TensorProto.FLOAT, [3], [0.2, 0.0, -0.1])
    b_em = helper.make_tensor("b_em", TensorProto.FLOAT, [3], [-0.1, 0.15, 0.05])

    mm_tl = helper.make_node("MatMul", ["sum_f", "w_tl"], ["tl_pre"])
    add_tl = helper.make_node("Add", ["tl_pre", "b_tl"], ["tl"])
    mm_dp = helper.make_node("MatMul", ["sum_f", "w_dp"], ["dp_pre"])
    add_dp = helper.make_node("Add", ["dp_pre", "b_dp"], ["dp"])
    mm_el = helper.make_node("MatMul", ["sum_f", "w_el"], ["el_pre"])
    add_el = helper.make_node("Add", ["el_pre", "b_el"], ["el"])
    mm_em = helper.make_node("MatMul", ["sum_f", "w_em"], ["eml_pre"])
    add_em = helper.make_node("Add", ["eml_pre", "b_em"], ["eml"])

    graph = helper.make_graph(
        [sum_out, cast, mm_tl, add_tl, mm_dp, add_dp, mm_el, add_el, mm_em, add_em],
        "synthetic_router",
        [seq, mask, ttype],
        [tl, dp, el, eml],
        [w_tl, w_dp, w_el, w_em, b_tl, b_dp, b_el, b_em],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 11)])
    model.ir_version = 9
    onnx.checker.check_model(model)
    return model


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    tok_path = ROOT / "tokenizer.json"
    tok_path.write_text(json.dumps(TOKENIZER), encoding="utf-8")

    model = build_model()
    onnx_path = ROOT / "synthetic_router_int8.onnx"
    onnx.save(model, onnx_path)

    onnx_bytes = onnx_path.stat().st_size
    config = {
        "version": "v7",
        "onnx_file": onnx_path.name,
        "onnx_sha256": sha256_file(onnx_path),
        "onnx_bytes": onnx_bytes,
        "tokenizer_sha256": sha256_file(tok_path),
        "max_length": 512,
        "head_tokens": 160,
        "tail_tokens": 352,
        "temperatures": [1.0, 1.0, 1.0],
        "default_preset": "quality_q97",
        "presets": {"quality_q97": {"tau_low": 0.77, "tau_mid": 0.58}},
        "synthetic_fixture": True,
    }
    (ROOT / "production_config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote fixtures under {ROOT}")


if __name__ == "__main__":
    main()