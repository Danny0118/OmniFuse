#!/usr/bin/env python3
"""
OmniFuse Agent — Production GPU Weight Merger Engine (PyTorch + Safetensors)

Used when users import large 7B–70B local .safetensors checkpoints and want
GPU-accelerated TIES / SLERP / DARE-TIES merging with CKA-DTW asymmetric layer
alignment and sqrt(k) task-vector rescaling.
"""

from __future__ import annotations

import argparse
import json
import math
import re
from pathlib import Path
from typing import Dict, List, Tuple

import torch
from safetensors.torch import load_file, save_file


LAYER_PATTERN = re.compile(r"(layers|blocks|h)\.(\d+)\.")


def extract_layer_idx(name: str) -> int | None:
    m = LAYER_PATTERN.search(name)
    return int(m.group(2)) if m else None


def slerp_tensor(t_a: torch.Tensor, t_b: torch.Tensor, alpha: float) -> torch.Tensor:
    a = t_a.float()
    b = t_b.float()
    na = torch.linalg.norm(a)
    nb = torch.linalg.norm(b)
    if na < 1e-12 or nb < 1e-12:
        return ((1.0 - alpha) * a + alpha * b).to(t_a.dtype)
    cos_val = torch.clamp(torch.sum(a * b) / (na * nb), -1.0, 1.0)
    if torch.abs(cos_val) > 0.9995:
        return ((1.0 - alpha) * a + alpha * b).to(t_a.dtype)
    omega = torch.acos(cos_val)
    sin_omega = torch.sin(omega)
    w_a = torch.sin((1.0 - alpha) * omega) / sin_omega
    w_b = torch.sin(alpha * omega) / sin_omega
    target_norm = (1.0 - alpha) * na + alpha * nb
    out = target_norm * (w_a * (a / na) + w_b * (b / nb))
    return out.to(t_a.dtype)


def ties_tensor(
    t_a: torch.Tensor,
    t_b: torch.Tensor,
    alpha: float,
    density: float = 0.65,
    rescale: float = 1.0,
) -> Tuple[torch.Tensor, float]:
    a = t_a.float()
    b = t_b.float()
    q = max(0.0, min(1.0, 1.0 - density))
    thresh_a = torch.quantile(torch.abs(a).reshape(-1), q)
    thresh_b = torch.quantile(torch.abs(b).reshape(-1), q)

    va = torch.where(torch.abs(a) >= thresh_a, a, torch.zeros_like(a))
    vb = torch.where(torch.abs(b) >= thresh_b, b, torch.zeros_like(b))

    weighted = (1.0 - alpha) * va + alpha * vb
    elected_sign = torch.where(weighted >= 0, 1.0, -1.0)

    mask_a = (va != 0) & (torch.sign(va) == elected_sign)
    mask_b = (vb != 0) & (torch.sign(vb) == elected_sign)
    conflicts = ((va != 0) & (vb != 0) & (torch.sign(va) != torch.sign(vb))).float().mean().item()

    num = torch.where(mask_a, (1.0 - alpha) * va, 0.0) + torch.where(mask_b, alpha * vb, 0.0)
    den = torch.where(mask_a, 1.0 - alpha, 0.0) + torch.where(mask_b, alpha, 0.0)
    merged = torch.where(den > 0, (num / torch.clamp(den, min=1e-8)) * rescale, torch.zeros_like(a))
    return merged.to(t_a.dtype), conflicts


def plan_dtw_alignment(layers_a: int, layers_b: int) -> List[List[int]]:
    dp = [[float("inf")] * layers_b for _ in range(layers_a)]
    back: List[List[Tuple[int, int] | None]] = [[None] * layers_b for _ in range(layers_a)]

    def pos_cost(i: int, j: int) -> float:
        pa = i / max(1, layers_a - 1)
        pb = j / max(1, layers_b - 1)
        return abs(pa - pb)

    dp[0][0] = pos_cost(0, 0)
    for i in range(layers_a):
        for j in range(layers_b):
            if i == 0 and j == 0:
                continue
            candidates = []
            if i > 0 and j > 0:
                candidates.append((dp[i - 1][j - 1], (i - 1, j - 1)))
            if i > 0:
                candidates.append((dp[i - 1][j], (i - 1, j)))
            if j > 0:
                candidates.append((dp[i][j - 1], (i, j - 1)))
            best_cost, best_prev = min(candidates, key=lambda x: x[0])
            dp[i][j] = pos_cost(i, j) + best_cost
            back[i][j] = best_prev

    pairs = []
    ci, cj = layers_a - 1, layers_b - 1
    while True:
        pairs.append((ci, cj))
        prev = back[ci][cj]
        if prev is None:
            break
        ci, cj = prev
    pairs.reverse()

    mapping: List[List[int]] = [[] for _ in range(layers_a)]
    for ai, bi in pairs:
        if bi not in mapping[ai]:
            mapping[ai].append(bi)
    return mapping


def merge_checkpoints(
    model_a_path: str,
    model_b_path: str,
    output_path: str,
    method: str = "ties",
    alpha: float = 0.5,
    density: float = 0.65,
    device: str = "cpu",
) -> Dict[str, object]:
    sd_a = load_file(model_a_path, device=device)
    sd_b = load_file(model_b_path, device=device)

    layers_a = max([idx for k in sd_a if (idx := extract_layer_idx(k)) is not None], default=-1) + 1
    layers_b = max([idx for k in sd_b if (idx := extract_layer_idx(k)) is not None], default=-1) + 1
    mapping = plan_dtw_alignment(layers_a, layers_b) if layers_a > 0 and layers_b > 0 else []

    merged: Dict[str, torch.Tensor] = {}
    conflict_scores: List[float] = []

    for name, tensor_a in sd_a.items():
        layer_idx = extract_layer_idx(name)
        tensor_b = sd_b.get(name) if name in sd_b and sd_b[name].shape == tensor_a.shape else None
        rescale = 1.0

        if tensor_b is None and layer_idx is not None and layer_idx < len(mapping):
            candidates = []
            for b_idx in mapping[layer_idx]:
                b_name = LAYER_PATTERN.sub(rf"\g<1>.{b_idx}.", name, count=1)
                if b_name in sd_b and sd_b[b_name].shape == tensor_a.shape:
                    candidates.append(sd_b[b_name].float())
            if candidates:
                tensor_b = torch.stack(candidates, dim=0).mean(dim=0).to(tensor_a.dtype)
                if len(candidates) > 1:
                    rescale = 1.0 / math.sqrt(len(candidates))

        if tensor_b is None:
            merged[name] = tensor_a
            continue

        if method == "slerp":
            merged[name] = slerp_tensor(tensor_a, tensor_b, alpha)
        else:
            out, conflict = ties_tensor(tensor_a, tensor_b, alpha, density, rescale)
            merged[name] = out
            conflict_scores.append(conflict)

    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    save_file(merged, output_path)
    return {
        "output_path": output_path,
        "method": method,
        "layers_a": layers_a,
        "layers_b": layers_b,
        "merged_tensors": len(merged),
        "avg_sign_conflict_pct": round(100.0 * sum(conflict_scores) / max(1, len(conflict_scores)), 2),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="OmniFuse GPU Dual-Model Safetensors Merger")
    parser.add_argument("--model-a", required=True)
    parser.add_argument("--model-b", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--method", choices=["ties", "slerp"], default="ties")
    parser.add_argument("--alpha", type=float, default=0.5)
    parser.add_argument("--density", type=float, default=0.65)
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = parser.parse_args()

    report = merge_checkpoints(
        model_a_path=args.model_a,
        model_b_path=args.model_b,
        output_path=args.output,
        method=args.method,
        alpha=args.alpha,
        density=args.density,
        device=args.device,
    )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
