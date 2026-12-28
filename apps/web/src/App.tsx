import { lazy, Suspense, useCallback, useEffect, useState, type ReactElement } from "react";
import { deviceChanged } from "./device";
import {
  NOTICE_DENIED,
  NOTICE_DISCONNECTED,
  PairingError,
  clearToken,
  codeFromHash,
  isDeviceGone,
  saveToken,
  startPhase,
  whoAmI,
  type FetchFn,
  type Phase,
  type StorageLike,
} from "./pairing";
import { PairingScreen } from "./PairingScreen";

const Remote = lazy(() => import("./Remote"));

/** How often a waiting phone asks whether the computer allowed it, and how often a paired one checks it still is. */
const WAIT_POLL_MS = 2000;
const CHECK_MS = 30_000;
const WHOAMI_TIMEOUT_MS = 15_000;

function storage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null; // storage blocked: the token lives for this page only
  }
}

const pageFetch: FetchFn = (url, init) => window.fetch(url, init);

/**
 * The phone's client: the pairing screen until the computer allows this device, then the shared UI on a bridge to the
 * same origin (the harness's tunnel listener) with the device token, long-poll events and a fetch that notices a revoke.
 */
export default function App() {
  const base = window.location.origin;
  // Pure read in useState (idempotent under StrictMode double-invocation); the effect below strips the code from history.
  const [hashCode] = useState(() => codeFromHash(window.location.hash));
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [fatal, setFatal] = useState<string | null>(null);
  const [checkRun, setCheckRun] = useState(0);

  useEffect(() => {
    if (hashCode && codeFromHash(window.location.hash)) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, [hashCode]);

  const gone = useCallback((notice: string) => {
    clearToken(storage());
    setPhase({ kind: "pair", code: "", notice });
  }, []);

  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    startPhase(pageFetch, base, storage(), hashCode, controller.signal).then(
      (p) => live && !controller.signal.aborted && setPhase(p),
      (e: unknown) => {
        if (!live || controller.signal.aborted) return;
        setFatal(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [base, hashCode, checkRun]);

  // Waiting for "Allow" on the computer; ready: a quiet check that the device is still paired.
  const token = phase.kind === "waiting" || phase.kind === "ready" ? phase.token : null;
  const waiting = phase.kind === "waiting";
  useEffect(() => {
    if (!token) return;
    const intervalMs = waiting ? WAIT_POLL_MS : CHECK_MS;
    let live = true;
    let timer: number | null = null;
    let reqTimeout: number | null = null;
    let inFlight: AbortController | null = null;

    const schedule = () => {
      if (!live) return;
      timer = window.setTimeout(poll, intervalMs);
    };

    const poll = () => {
      timer = null;
      if (!live) return;
      if (document.hidden) {
        schedule();
        return;
      }
      const controller = new AbortController();
      inFlight = controller;
      reqTimeout = window.setTimeout(() => controller.abort(), WHOAMI_TIMEOUT_MS);
      whoAmI(pageFetch, base, token, controller.signal)
        .then(
          (me) => {
            if (!live) return;
            if (waiting && me.status === "active") setPhase({ kind: "ready", token, me });
            // The computer switched this device to read-only (or back): the UI follows without a reload.
            else if (!waiting && me.status === "active") setPhase((p) => (p.kind === "ready" && deviceChanged(p.me, me) ? { ...p, me } : p));
          },
          (e: unknown) => {
            if (!live || controller.signal.aborted) return;
            if (e instanceof PairingError && isDeviceGone(e.status, e.code)) gone(waiting ? NOTICE_DENIED : NOTICE_DISCONNECTED);
          },
        )
        .finally(() => {
          if (reqTimeout !== null) {
            window.clearTimeout(reqTimeout);
            reqTimeout = null;
          }
          if (inFlight === controller) inFlight = null;
          schedule();
        });
    };

    schedule();
    return () => {
      live = false;
      if (timer !== null) window.clearTimeout(timer);
      if (reqTimeout !== null) window.clearTimeout(reqTimeout);
      inFlight?.abort();
    };
  }, [base, token, waiting, gone]);

  const lost = useCallback(() => gone(NOTICE_DISCONNECTED), [gone]);
  const onPaired = useCallback((t: string, name: string) => {
    saveToken(storage(), t);
    setFatal(null);
    setPhase({ kind: "waiting", token: t, name });
  }, []);
  const retry = useCallback(() => {
    setFatal(null);
    setPhase({ kind: "checking" });
    setCheckRun((n) => n + 1);
  }, []);

  /** Pairing screens fill the viewport; the shared UI uses `h-full` under OctoApp's frame (decision: no min-h-dvh there). */
  const shell = (body: ReactElement, frame: "viewport" | "app" = "viewport") => (
    <div className={frame === "viewport" ? "flex min-h-dvh flex-col bg-window text-fg" : "flex h-full flex-col bg-window text-fg"}>{body}</div>
  );

  if (fatal) return shell(<PairingScreen base={base} phase={{ kind: "pair", code: hashCode ?? "", notice: fatal }} onPaired={onPaired} onRetry={retry} />);
  if (phase.kind === "ready") {
    return shell(
      <Suspense
        fallback={
          <main className="flex min-h-full flex-1 flex-col items-center justify-center px-4 text-sm text-fg-2">
            <section role="status" className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-panel-edge bg-panel p-card shadow-panel">
              <p className="text-heading text-fg">Loading Octo…</p>
              <div className="flex flex-col gap-2" aria-hidden>
                <p className="h-3 w-28 animate-pulse rounded bg-raised" />
                <p className="h-24 w-full animate-pulse rounded-md bg-raised" />
              </div>
            </section>
          </main>
        }
      >
        <Remote token={phase.token} base={base} me={phase.me} onGone={lost} />
      </Suspense>,
      "app",
    );
  }
  return shell(
    <PairingScreen
      key={phase.kind}
      base={base}
      phase={phase}
      onPaired={onPaired}
      {...(phase.kind === "checking" || phase.kind === "pair" ? { onRetry: retry } : {})}
    />,
  );
}
