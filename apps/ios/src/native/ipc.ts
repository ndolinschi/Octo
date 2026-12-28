export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw new Error(`Tauri runtime unavailable for command ${command}`);
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<T>(command, args);
}

export async function invokeVoid(command: string, args?: Record<string, unknown>): Promise<void> {
  await invokeNative<null>(command, args);
}

export async function listenNative(event: string, handler: (payload: unknown) => void): Promise<() => void> {
  if (!isTauri()) {
    return () => {};
  }
  const { listen } = await import("@tauri-apps/api/event");
  return await listen<unknown>(event, (ev) => handler(ev.payload));
}
