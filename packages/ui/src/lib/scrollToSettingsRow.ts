/**
 * Scrolls a settings search hit into view after its lazy section chunk paints the row.
 * Returns a cleanup for section change / unmount.
 */
export function scrollToSettingsRow(scroller: HTMLElement, target: { id: string; fallback?: string }, onDone: () => void): () => void {
  let cancelled = false;
  const deadline = Date.now() + 3000;

  const rowEl = () => {
    const primary = document.getElementById(`row-${target.id}`);
    if (primary) return primary;
    if (target.fallback) return document.getElementById(`row-${target.fallback}`);
    return null;
  };

  const tryScroll = (): boolean => {
    if (cancelled) return true;
    const row = rowEl();
    if (!row) return false;
    row.scrollIntoView({ block: "center" });
    row.querySelector<HTMLElement>("button, input, a[href]")?.focus({ preventScroll: true });
    onDone();
    return true;
  };

  if (tryScroll()) return () => undefined;

  const observer = new MutationObserver(() => {
    if (tryScroll()) observer.disconnect();
  });
  observer.observe(scroller, { childList: true, subtree: true });

  const tick = window.setInterval(() => {
    if (tryScroll() || Date.now() > deadline) {
      observer.disconnect();
      window.clearInterval(tick);
      if (!cancelled && Date.now() > deadline) onDone();
    }
  }, 50);

  return () => {
    cancelled = true;
    observer.disconnect();
    window.clearInterval(tick);
  };
}
