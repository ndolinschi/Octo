import type { LocalModRecord, ModeSpec, PluginModRecord } from "@octo/agent-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, structuredError } from "../../lib/format";
import { useApp } from "../../state/app";
import { publishPluginBusEvent, subscribePluginBusEvents } from "../../state/pluginRuntimeBus";

export type LoadState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; local: LocalModRecord[]; plugin: PluginModRecord[] };

function notifyLocalModesUpdated(id: string, reason: string): void {
  publishPluginBusEvent({
    eventId: `ui-modes-${Date.now()}`,
    seq: 0,
    type: "modes.updated",
    source: "ui",
    timestamp: new Date().toISOString(),
    payload: { id, reason },
  });
}

function triggerZipDownload(data: ArrayBuffer, filename: string, type: string): void {
  const blob = new Blob([data], { type: type || "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Settings -> Modes data: loads local and plugin mods (refetching on plugin bus events), and runs the local-mod
 * create / update / delete / `.zip` export actions with their dialogs' state and the result notice.
 */
export function useLocalMods() {
  const { bridge, health, retry: appRetry } = useApp();
  const modesApi = bridge.modes;
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<{ mode: "create" } | { mode: "edit"; mod: LocalModRecord } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LocalModRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const reqRef = useRef(0);

  const fetchModes = useCallback(
    async (silent = false) => {
      if (!modesApi || health !== "online") return;
      const req = ++reqRef.current;
      if (!silent) setLoad((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
      try {
        const res = await modesApi.list();
        if (req !== reqRef.current) return;
        setLoad({ status: "ready", local: res.modes, plugin: res.pluginModes });
      } catch (err) {
        if (req !== reqRef.current) return;
        setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
      }
    },
    [modesApi, health],
  );

  useEffect(() => {
    if (!modesApi || health !== "online") return;
    let alive = true;
    const req = ++reqRef.current;
    void modesApi
      .list()
      .then((res) => {
        if (alive && req === reqRef.current) setLoad({ status: "ready", local: res.modes, plugin: res.pluginModes });
      })
      .catch((err: unknown) => {
        if (alive && req === reqRef.current) {
          setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
        }
      });
    const unsub = subscribePluginBusEvents((env) => {
      if (alive && ((env.type === "modes.updated" && env.source !== "ui") || env.type.startsWith("plugin."))) {
        void fetchModes(true);
      }
    });
    return () => {
      alive = false;
      reqRef.current += 1;
      unsub();
    };
  }, [modesApi, health, attempt, fetchModes]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    if (health === "offline") appRetry();
    else setAttempt((n) => n + 1);
  }, [health, appRetry]);

  const saveMod = async (spec: ModeSpec) => {
    if (!modesApi) return;
    setActionNotice(null);
    const isEdit = editor?.mode === "edit";
    const saved = isEdit ? await modesApi.update(editor.mod.id, spec) : await modesApi.create(spec);
    setLoad((prev) => {
      if (prev.status !== "ready") return { status: "ready", local: [saved], plugin: [] };
      const exists = prev.local.some((m) => m.id === saved.id);
      const local = exists ? prev.local.map((m) => (m.id === saved.id ? saved : m)) : [...prev.local, saved];
      return { ...prev, local };
    });
    notifyLocalModesUpdated(saved.id, isEdit ? "updated" : "created");
    setEditor(null);
    setActionNotice({ tone: "success", text: `${isEdit ? "Saved" : "Created"} mode "${saved.name}".` });
  };

  const runDelete = async (mod: LocalModRecord) => {
    if (!modesApi) return;
    setDeleting(true);
    setActionNotice(null);
    try {
      await modesApi.remove(mod.id);
      setLoad((prev) => (prev.status === "ready" ? { ...prev, local: prev.local.filter((m) => m.id !== mod.id) } : prev));
      notifyLocalModesUpdated(mod.id, "deleted");
      setConfirmDelete(null);
      setActionNotice({ tone: "success", text: `Deleted mode "${mod.name}".` });
    } catch (err) {
      setActionNotice({ tone: "error", text: structuredError(err)?.message ?? errorMessage(err) });
      setConfirmDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const exportMod = async (mod: LocalModRecord) => {
    if (!modesApi || exportingId !== null) return;
    setExportingId(mod.id);
    setActionNotice(null);
    try {
      const zip = await modesApi.exportZip(mod.id);
      triggerZipDownload(zip.data, zip.filename, zip.type);
      setActionNotice({ tone: "success", text: `Exported "${zip.filename}" as an installable plugin bundle.` });
    } catch (err) {
      setActionNotice({ tone: "error", text: structuredError(err)?.message ?? errorMessage(err) });
    } finally {
      setExportingId(null);
    }
  };

  return {
    modesApi,
    health,
    load,
    retry,
    editor,
    setEditor,
    confirmDelete,
    setConfirmDelete,
    deleting,
    exportingId,
    actionNotice,
    saveMod,
    runDelete,
    exportMod,
  };
}
