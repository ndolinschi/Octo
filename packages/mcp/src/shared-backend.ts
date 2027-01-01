import { createBackend, StandaloneBackend, type OctoBackend } from "./backend.js";

let shared: OctoBackend | undefined;
let sharedRouterUrl: string | undefined;

export function getSharedBackend(routerUrl?: string): OctoBackend {
  const url = routerUrl ?? process.env.OCTO_ROUTER_URL;
  if (shared && url === sharedRouterUrl) {
    return shared;
  }
  shared = createBackend(url);
  sharedRouterUrl = url;
  return shared;
}

export function resetSharedBackendForTests(): void {
  shared = undefined;
  sharedRouterUrl = undefined;
}

/** Preload ONNX when OCTO_ML_MODELS_DIR is configured (fail fast on bad assets). */
export async function warmupSharedMlBackend(): Promise<void> {
  const backend = getSharedBackend();
  if (backend instanceof StandaloneBackend) {
    await backend.engine.layer1.ready();
    if (process.env.OCTO_ML_REQUIRE_ONNX === "1" && !backend.engine.layer1.onnxV7 && !backend.engine.layer1.onnxV8) {
      throw backend.engine.layer1.onnxLoadFailure ?? new Error("ONNX required but not loaded");
    }
  }
}
