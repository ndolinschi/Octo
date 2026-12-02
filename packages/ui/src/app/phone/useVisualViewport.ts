import { useEffect } from "react";

/** Below this, a shrunk visual viewport is browser chrome (an address bar), not the on-screen keyboard. */
const KEYBOARD_MIN = 80;

/**
 * Direction 7: the on-screen keyboard. The app's frame follows the visual viewport (`--octo-vvh`, `--octo-vv-top` on the root
 * element; `styles.css` places `[data-app-root]` with them), so the composer stays visible right above the keyboard while the
 * conversation keeps its scroll position; `--octo-kb` (the keyboard's height) lifts bottom sheets; `data-keyboard` drops the
 * bottom safe-area inset while it is up. Pinch-zoom (scale ≠ 1) leaves the frame alone. Without `visualViewport` (old
 * engines) nothing is set and the CSS falls back to `--octo-frame` (`100dvh`, or `100vh` where `dvh` is unsupported).
 */
export function useVisualViewport(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let last: { vvh: number; vvTop: number; kb: number; hasKb: boolean } | null = null;
    const clear = () => {
      if (last === null) return;
      last = null;
      for (const p of ["--octo-vvh", "--octo-vv-top", "--octo-kb"]) root.style.removeProperty(p);
      root.removeAttribute("data-keyboard");
    };
    const update = () => {
      if (Math.abs(vv.scale - 1) > 0.01) return clear();
      const vvh = Math.round(vv.height);
      const vvTop = Math.round(vv.offsetTop);
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      const hasKb = kb > KEYBOARD_MIN;
      if (last?.vvh === vvh && last.vvTop === vvTop && last.kb === kb && last.hasKb === hasKb) return;
      if (last?.vvh !== vvh) root.style.setProperty("--octo-vvh", `${vvh}px`);
      if (last?.vvTop !== vvTop) root.style.setProperty("--octo-vv-top", `${vvTop}px`);
      if (last?.kb !== kb) root.style.setProperty("--octo-kb", `${kb}px`);
      if (last?.hasKb !== hasKb) root.toggleAttribute("data-keyboard", hasKb);
      last = { vvh, vvTop, kb, hasKb };
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      clear();
    };
  }, []);
}
