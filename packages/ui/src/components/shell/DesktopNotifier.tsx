import { useEffect, useRef } from "react";
import { detectNotificationEvents, fireDesktopNotification, useNotificationsPref, type SessionSnapshot } from "../../lib/notifications";
import { navigate } from "../../lib/route";
import { useApp } from "../../state/app";
import { useHost } from "../../state/host";
import { useSessionIndex } from "../../state/sessionIndex";

/**
 * Parity B8 / Claude Code Desktop: watches session transitions across all projects and fires native desktop/iOS
 * notifications when a session finishes, fails, or needs input while the window is hidden/unfocused, and syncs
 * pending attention counts to `host.setBadgeCount` when supported.
 * Mounted lazily by AppShell so it costs nothing in the initial entry bundle.
 */
export default function DesktopNotifier() {
  const pref = useNotificationsPref();
  const { projects } = useApp();
  const host = useHost();
  const enabled = pref === "on";
  const index = useSessionIndex(enabled ? projects : null);
  const prevRef = useRef<Map<string, SessionSnapshot> | null>(null);

  useEffect(() => {
    if (!host.setBadgeCount || !projects) return;
    let count = 0;
    for (const p of projects) {
      const pending = (p.pending_approvals ?? 0) + (p.pending_inputs ?? 0);
      count += pending > 0 ? pending : p.needs_you ? 1 : 0;
    }
    host.setBadgeCount(count);
  }, [host, projects]);

  useEffect(() => {
    if (!enabled) {
      prevRef.current = null;
      return;
    }
    if (!index.loaded) return;
    const prev = prevRef.current;
    const next = new Map<string, SessionSnapshot>();
    for (const s of index.all) next.set(`${s.project_id}:${s.id}`, s);
    prevRef.current = next;
    if (!prev) return;
    for (const ev of detectNotificationEvents(prev, index.all)) {
      const onClick = () => navigate(ev.projectId, null, ev.sessionId);
      if (host.notify) host.notify({ id: ev.id, title: ev.title, body: ev.body, onClick });
      else fireDesktopNotification(ev, onClick);
    }
  }, [enabled, index.loaded, index.all, host]);

  return null;
}
