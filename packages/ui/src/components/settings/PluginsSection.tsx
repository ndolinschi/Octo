import type { ExtensionRecord, ExtensionsApi } from "@octo/agent-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, structuredError } from "../../lib/format";
import { useApp } from "../../state/app";
import {
  hasPluginRuntimeBridge,
  notifyPluginRecord,
  notifyPluginUnloaded,
  subscribePluginBusEvents,
  subscribePluginBusReconnect,
} from "../../state/pluginRuntimeBus";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { FileInput, type FileInputHandle } from "../primitives/FileInput";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { PluginSlot } from "../shared/PluginSlot";
import { LoadErrorRow, SettingsGroup, SettingsRow } from "./parts";
import { PluginDropzone, PluginRow, type ConfigSession } from "./PluginParts";

type LoadState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; extensions: ExtensionRecord[] };

/**
 * Settings -> Plugins (`#/settings/plugins`): install `.zip` extension bundles, enable or disable
 * active plugins, configure schema-backed settings, inspect permissions/errors, and uninstall.
 */
export function PluginsSection() {
  const { bridge, health, retry: appRetry } = useApp();
  const extensionsApi: ExtensionsApi | undefined = bridge.extensions;

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [installing, setInstalling] = useState(false);
  const [pendingArchive, setPendingArchive] = useState<File | null>(null);
  const [installNotice, setInstallNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [configSession, setConfigSession] = useState<ConfigSession | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState<ExtensionRecord | null>(null);
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallError, setUninstallError] = useState<string | null>(null);
  const fileInputRef = useRef<FileInputHandle>(null);
  const reqRef = useRef(0);
  const installingRef = useRef(false);

  const fetchList = useCallback(
    async (silent = false) => {
      if (!extensionsApi || health !== "online") return;
      const req = ++reqRef.current;
      if (!silent) setLoad((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
      try {
        const extensions = await extensionsApi.list();
        if (req !== reqRef.current) return;
        setLoad({ status: "ready", extensions });
      } catch (err) {
        if (req !== reqRef.current) return;
        setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
      }
    },
    [extensionsApi, health],
  );

  useEffect(() => {
    if (!extensionsApi || health !== "online") return;
    let alive = true;
    let opened = false;
    let syncOnOpen = false;
    const req = ++reqRef.current;
    void extensionsApi
      .list()
      .then((extensions) => {
        if (alive && req === reqRef.current) setLoad({ status: "ready", extensions });
      })
      .catch((err: unknown) => {
        if (alive && req === reqRef.current) {
          syncOnOpen = true;
          setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
        }
      });

    if (hasPluginRuntimeBridge()) {
      const unsubEvents = subscribePluginBusEvents((env) => {
        if (alive && env.type.startsWith("plugin.")) {
          void fetchList(true);
        }
      });
      const unsubReconnect = subscribePluginBusReconnect(() => {
        if (alive) {
          void fetchList(true);
        }
      });
      return () => {
        alive = false;
        reqRef.current += 1;
        unsubEvents();
        unsubReconnect();
      };
    }

    const unsub = extensionsApi.subscribeEvents(
      (env) => {
        if (env.type.startsWith("plugin.")) {
          void fetchList(true);
        }
      },
      () => {
        syncOnOpen = true;
      },
      () => {
        if (!alive) return;
        if (opened || syncOnOpen) {
          syncOnOpen = false;
          void fetchList(true);
        }
        opened = true;
      },
    );
    return () => {
      alive = false;
      reqRef.current += 1;
      unsub();
    };
  }, [extensionsApi, health, attempt, fetchList]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    if (health === "offline") appRetry();
    else setAttempt((n) => n + 1);
  }, [health, appRetry]);

  const requestInstallArchive = useCallback(
    (file: File) => {
      if (!extensionsApi || installingRef.current || installing || health !== "online") return;
      if (!file.name.toLowerCase().endsWith(".zip")) {
        setInstallNotice({ tone: "error", text: `Expected a .zip archive, got "${file.name}".` });
        return;
      }
      setInstallNotice(null);
      setPendingArchive(file);
    },
    [extensionsApi, installing, health],
  );

  const installArchive = useCallback(
    async (file: File) => {
      if (!extensionsApi || installingRef.current || installing || health !== "online") return;
      installingRef.current = true;
      setInstalling(true);
      setInstallNotice(null);
      try {
        const buf = await file.arrayBuffer();
        const installed = await extensionsApi.installZip(new Uint8Array(buf), { enable: true });
        notifyPluginRecord(installed);
        setPendingArchive(null);
        setInstallNotice({
          tone: "success",
          text: `Installed ${installed.name} v${installed.version}.`,
        });
        await fetchList(true);
      } catch (err) {
        setPendingArchive(null);
        setInstallNotice({
          tone: "error",
          text: structuredError(err)?.message ?? errorMessage(err),
        });
      } finally {
        installingRef.current = false;
        setInstalling(false);
      }
    },
    [extensionsApi, installing, health, fetchList],
  );

  const handleFiles = useCallback(
    (files: File[]) => {
      const [first] = files;
      if (!first) return;
      requestInstallArchive(first);
    },
    [requestInstallArchive],
  );

  const handleToggle = useCallback(
    async (record: ExtensionRecord, nextEnabled: boolean) => {
      if (!extensionsApi) return;
      const updated = nextEnabled ? await extensionsApi.enable(record.id) : await extensionsApi.disable(record.id);
      if (updated.status === "active") {
        notifyPluginRecord(updated);
      } else {
        notifyPluginUnloaded(updated.id);
      }
      setLoad((prev) =>
        prev.status === "ready"
          ? {
              status: "ready",
              extensions: prev.extensions.map((item) => (item.id === updated.id ? updated : item)),
            }
          : prev,
      );
    },
    [extensionsApi],
  );

  const handleOpenConfigure = useCallback(
    async (record: ExtensionRecord) => {
      if (!extensionsApi) return;
      const res = await extensionsApi.getConfig(record.id);
      setConfigSession((prev) => ({
        plugin: record,
        config: res.config,
        schema: res.schema ?? record.configSchema,
        revision: (prev?.revision ?? 0) + 1,
      }));
    },
    [extensionsApi],
  );

  const handleSaveConfig = useCallback(
    async (id: string, config: Record<string, unknown>) => {
      if (!extensionsApi) return;
      const updated = await extensionsApi.setConfig(id, config);
      if (updated.status === "active") {
        notifyPluginRecord(updated);
      } else {
        notifyPluginUnloaded(updated.id);
      }
      setLoad((prev) =>
        prev.status === "ready"
          ? {
              status: "ready",
              extensions: prev.extensions.map((item) => (item.id === updated.id ? updated : item)),
            }
          : prev,
      );
      setConfigSession(null);
    },
    [extensionsApi],
  );

  const runUninstall = useCallback(
    async (record: ExtensionRecord) => {
      if (!extensionsApi) return;
      setUninstalling(true);
      setUninstallError(null);
      try {
        await extensionsApi.uninstall(record.id);
        notifyPluginUnloaded(record.id);
        setLoad((prev) =>
          prev.status === "ready"
            ? {
                status: "ready",
                extensions: prev.extensions.filter((item) => item.id !== record.id),
              }
            : prev,
        );
        setConfigSession((prev) => (prev?.plugin.id === record.id ? null : prev));
        setConfirmUninstall(null);
      } catch (err) {
        setUninstallError(structuredError(err)?.message ?? errorMessage(err));
      } finally {
        setUninstalling(false);
      }
    },
    [extensionsApi],
  );

  if (!extensionsApi) {
    return (
      <div data-plugins-settings className="flex flex-col gap-6">
        <Notice tone="info" form="block" title="Runtime plugins require a compatible service">
          This connection does not expose the extensions API. Update or restart Octo&apos;s local service to manage .zip plugins.
        </Notice>
      </div>
    );
  }

  return (
    <div data-plugins-settings id="row-plugins-manager" className="flex scroll-mt-6 flex-col gap-6">
      <SettingsGroup label="Install">
        <div className="flex flex-col gap-3 px-settings-inset py-4">
          <FileInput ref={fileInputRef} accept=".zip,application/zip" label="Choose plugin .zip archive" onFiles={handleFiles} />
          <PluginDropzone
            installing={installing}
            disabled={installing || health !== "online"}
            onPick={() => fileInputRef.current?.open()}
            onArchive={requestInstallArchive}
          />
          <Notice tone="warn" form="block" title="Only install plugins you trust">
            Plugin frontends run in Octo&apos;s page context with no sandbox isolation, and plugin backends run locally with your user account&apos;s
            permissions.
          </Notice>
          {installNotice && <Notice tone={installNotice.tone}>{installNotice.text}</Notice>}
        </div>
      </SettingsGroup>

      <SettingsGroup label="Installed plugins">
        {health === "offline" && load.status !== "ready" ? (
          <LoadErrorRow
            what="plugins"
            message="Octo's local service is offline"
            hint="Check that Octo's local service is running, then retry."
            onRetry={retry}
          />
        ) : load.status === "loading" ? (
          <div className="px-settings-inset py-3" aria-busy>
            <SkeletonList count={3} size="lg" twoLine />
          </div>
        ) : load.status === "error" ? (
          <LoadErrorRow what="plugins" message={load.message} hint="Check that Octo's local service is running, then retry." onRetry={retry} />
        ) : load.extensions.length === 0 ? (
          <SettingsRow title="No plugins installed" description="Upload a .zip plugin archive above to add custom hooks, tool interceptors, and UI panels." />
        ) : (
          load.extensions.map((record) => (
            <PluginRow
              key={record.id}
              record={record}
              disabled={health !== "online"}
              configuring={configSession?.plugin.id === record.id}
              configSession={configSession}
              onToggle={handleToggle}
              onOpenConfigure={handleOpenConfigure}
              onCloseConfigure={() => setConfigSession(null)}
              onSaveConfig={handleSaveConfig}
              onRequestUninstall={(target) => {
                setUninstallError(null);
                setConfirmUninstall(target);
              }}
            />
          ))
        )}
      </SettingsGroup>

      <PluginSlot name="settings.plugin" context={{ slot: "settings.plugin" }} />

      <Presence show={pendingArchive !== null}>
        {pendingArchive && (
          <Dialog
            title="Install plugin?"
            description="Review the trust model before installing and activating this plugin."
            width="sm"
            onClose={() => {
              if (!installing) setPendingArchive(null);
            }}
            footer={
              <>
                <Button variant="quiet" size="sm" disabled={installing} onClick={() => setPendingArchive(null)}>
                  Cancel
                </Button>
                <Button variant="primary" size="sm" loading={installing} disabled={installing} onClick={() => void installArchive(pendingArchive)}>
                  Install plugin
                </Button>
              </>
            }
          >
            <div data-plugin-install-trust className="flex flex-col gap-3">
              <p className="font-mono text-xs break-all text-fg-2">{pendingArchive.name}</p>
              <Notice tone="warn" form="block" title="Security notice">
                Plugin frontends run directly in the page context with no isolation, and plugin backends run with your user permissions. Only continue if you
                trust the author of this archive.
              </Notice>
            </div>
          </Dialog>
        )}
      </Presence>

      <Presence show={confirmUninstall !== null}>
        {confirmUninstall && (
          <Dialog
            title={`Uninstall ${confirmUninstall.name}?`}
            description="This removes the plugin files and stops all of its middleware hooks, background workers, and UI panels."
            width="sm"
            onClose={() => {
              if (!uninstalling) setConfirmUninstall(null);
            }}
            footer={
              <>
                <Button variant="quiet" size="sm" disabled={uninstalling} onClick={() => setConfirmUninstall(null)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" loading={uninstalling} disabled={uninstalling} onClick={() => void runUninstall(confirmUninstall)}>
                  Uninstall
                </Button>
              </>
            }
          >
            {uninstallError ? (
              <Notice tone="error">{uninstallError}</Notice>
            ) : (
              <p className="font-mono text-xs text-fg-3">{`${confirmUninstall.id} · v${confirmUninstall.version}`}</p>
            )}
          </Dialog>
        )}
      </Presence>
    </div>
  );
}
