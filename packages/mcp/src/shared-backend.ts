import { createBackend, type OctoBackend } from "./backend.js";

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
