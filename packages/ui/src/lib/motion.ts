/** Motion the code starts itself (Web Animations, smooth scrolling) stands down for the system's setting and for Settings → Appearance's "Reduce motion"; CSS motion obeys both in `styles.css`. */
export const reducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  (document.documentElement.dataset.motion === "reduced" ||
    (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches));
