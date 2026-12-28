import type { HostCapabilities } from "@octo/ui";
import { bytesToBase64 } from "../transport/nativeFetch";
import { invokeVoid, isTauri } from "./ipc";

async function pickImagesWithFileInput(): Promise<File[]> {
  return await new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = true;
    input.style.display = "none";
    document.body.appendChild(input);
    const cleanup = () => input.remove();
    input.addEventListener(
      "change",
      () => {
        const files = input.files ? Array.from(input.files) : [];
        cleanup();
        resolve(files);
      },
      { once: true },
    );
    input.addEventListener(
      "cancel",
      () => {
        cleanup();
        resolve([]);
      },
      { once: true },
    );
    input.click();
  });
}

async function sendNativeNotification(ev: { id: string; title: string; body: string; onClick?: () => void }): Promise<void> {
  if (isTauri()) {
    try {
      const mod = await import("@tauri-apps/plugin-notification");
      let granted = await mod.isPermissionGranted();
      if (!granted) {
        const status = await mod.requestPermission();
        granted = status === "granted";
      }
      if (granted) {
        mod.sendNotification({ title: ev.title, body: ev.body });
      }
      return;
    } catch {
      // Fall through cleanly.
    }
  }
  if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
    const n = new Notification(ev.title, { body: ev.body });
    if (ev.onClick) n.onclick = () => ev.onClick?.();
  }
}

export function buildIosHostCapabilities(opts: {
  remoteDevice: HostCapabilities["remoteDevice"];
  offlineSnapshot: HostCapabilities["offlineSnapshot"];
  computers?: HostCapabilities["computers"];
  computerOfProject?: HostCapabilities["computerOfProject"];
  onActiveProjectChange?: HostCapabilities["onActiveProjectChange"];
  reconnectComputer?: HostCapabilities["reconnectComputer"];
  disconnectComputer?: HostCapabilities["disconnectComputer"];
  openHostSwitcher(): void;
  openLocalDrawer(): void;
}): HostCapabilities {
  return {
    managesHarness: false,
    ...(opts.remoteDevice !== undefined ? { remoteDevice: opts.remoteDevice } : {}),
    ...(opts.offlineSnapshot !== undefined ? { offlineSnapshot: opts.offlineSnapshot } : {}),
    ...(opts.computers !== undefined ? { computers: opts.computers } : {}),
    ...(opts.computerOfProject !== undefined ? { computerOfProject: opts.computerOfProject } : {}),
    ...(opts.onActiveProjectChange !== undefined ? { onActiveProjectChange: opts.onActiveProjectChange } : {}),
    ...(opts.reconnectComputer !== undefined ? { reconnectComputer: opts.reconnectComputer } : {}),
    ...(opts.disconnectComputer !== undefined ? { disconnectComputer: opts.disconnectComputer } : {}),
    openHostSwitcher: opts.openHostSwitcher,
    openLocalDrawer: opts.openLocalDrawer,
    pickImages: pickImagesWithFileInput,
    notify(ev) {
      void sendNativeNotification(ev);
    },
    setBadgeCount(count) {
      if (!isTauri()) return;
      void invokeVoid("octo_set_badge_count", { count }).catch(() => {});
    },
    haptic(kind) {
      if (!isTauri()) return;
      void (async () => {
        try {
          const mod = await import("@tauri-apps/plugin-haptics");
          if (kind === "selection") await mod.selectionFeedback();
          else if (kind === "impact") await mod.impactFeedback("medium");
          else await mod.notificationFeedback(kind === "error" ? "error" : "success");
        } catch {
          // Haptics unavailable outside iOS simulator/device.
        }
      })();
    },
    async shareFile(file) {
      const bytes = typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content;
      if (isTauri()) {
        await invokeVoid("octo_share_file", {
          name: file.name,
          contentBase64: bytesToBase64(bytes),
          mimeType: file.mimeType,
        });
        return;
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy.buffer], { type: file.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      a.click();
      URL.revokeObjectURL(url);
    },
  };
}
