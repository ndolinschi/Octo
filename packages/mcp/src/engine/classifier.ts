import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FEATURE_NAMES } from "./economics.js";
import type { ContextAction } from "./types.js";

const pkgDir = dirname(fileURLToPath(import.meta.url));

export interface ClassifierWeights {
  feature_names: string[];
  actions: ContextAction[];
  W: number[][];
  b: number[];
  mean: number[];
  std: number[];
}

let cachedWeights: ClassifierWeights | undefined;

export function loadClassifierWeights(path?: string): ClassifierWeights {
  if (path === undefined && cachedWeights) {
    return cachedWeights;
  }
  const p = path ?? join(pkgDir, "..", "data", "classifier_weights.json");
  const data = JSON.parse(readFileSync(p, "utf8")) as ClassifierWeights;
  if (data.feature_names.length !== FEATURE_NAMES.length) {
    throw new Error(`classifier feature count mismatch: ${data.feature_names.length}`);
  }
  if (path === undefined) {
    cachedWeights = data;
  }
  return data;
}

export function clearClassifierCacheForTests(): void {
  cachedWeights = undefined;
}

function softmax(logits: number[]): number[] {
  const max = Math.max(...logits);
  const exps = logits.map((x) => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

export class FastMultinomialClassifier {
  readonly W: number[][];
  readonly b: number[];
  readonly mean: number[];
  readonly std: number[];

  constructor(weights: ClassifierWeights) {
    this.W = weights.W;
    this.b = weights.b;
    this.mean = weights.mean;
    this.std = weights.std;
  }

  predictProba(x: number[]): number[] {
    const xn = x.map((v, i) => (v - this.mean[i]!) / (this.std[i]! || 1));
    const logits = this.b.map((bias, j) => {
      let s = bias;
      for (let i = 0; i < xn.length; i += 1) {
        s += xn[i]! * (this.W[i]![j] ?? 0);
      }
      return s;
    });
    return softmax(logits);
  }
}
