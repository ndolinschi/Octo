import { lazy, Suspense } from "react";

// Demo-only review page for the v7 components (`?demo=1#/__v7`); a separate chunk, never loaded otherwise.
const V7Gallery = lazy(() => import("../components/v7/Gallery").then((m) => ({ default: m.Gallery })));
// Demo-only component library gallery (`?demo=1&gallery=1`, decision 90); a separate chunk, never loaded otherwise.
const Gallery = lazy(() => import("../components/primitives/Gallery").then((m) => ({ default: m.Gallery })));
const RunCardGallery = lazy(() => import("../components/chat/RunCardGallery").then((m) => ({ default: m.RunCardGallery })));
const loadDiffMonaco = () => import("../components/files/monaco");

/** Demo-only gallery views (`?demo=1#/__v7` and `?demo=1&gallery=1`), isolated so their chunk graph stays out of the entry preload table. */
export function DemoRoutes({ v7 }: { v7: boolean }) {
  if (v7) {
    return (
      <Suspense fallback={null}>
        <V7Gallery loadMonaco={loadDiffMonaco} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <Gallery>
        <Suspense fallback={null}>
          <RunCardGallery />
        </Suspense>
      </Gallery>
    </Suspense>
  );
}
