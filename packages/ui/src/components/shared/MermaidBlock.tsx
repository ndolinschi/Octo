import { Check, Copy, Maximize2, Minimize2, ZoomIn, ZoomOut } from "lucide-react";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { useLatest } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Segmented, type Segment } from "../primitives/Segmented";
import { Spinner } from "../primitives/Status";
import {
  formatMermaidError,
  getCachedMermaidResult,
  mermaidCacheKey,
  renderMermaid,
  scopeSvgIds,
  useDocumentThemeKey,
  type MermaidRenderResult,
} from "./mermaidRuntime";

type ViewMode = "diagram" | "source";

const VIEW_OPTIONS: readonly Segment<ViewMode>[] = [
  { id: "diagram", label: "Diagram" },
  { id: "source", label: "Source" },
];

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 6;
const ZOOM_STEP = 1.25;
const CANVAS_PAD = 24;
const INLINE_MAX_HEIGHT = 480;
const INLINE_MIN_HEIGHT = 120;

type RenderState =
  { key: string; code: string; result: MermaidRenderResult; error?: undefined } | { key: string; code: string; result?: undefined; error: string };

function clampZoom(next: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(next * 100) / 100));
}

function computeFitScale(viewportW: number, viewportH: number, naturalW: number, naturalH: number, allowUpscale: boolean): number {
  const availW = Math.max(120, viewportW - CANVAS_PAD * 2);
  const availH = Math.max(100, viewportH - CANVAS_PAD * 2);
  const raw = Math.min(availW / Math.max(1, naturalW), availH / Math.max(1, naturalH));
  return clampZoom(allowUpscale ? Math.min(2, raw) : Math.min(1, raw));
}

type CanvasMode = "fit" | "custom";

type MermaidCanvasProps = {
  result: MermaidRenderResult;
  mode: CanvasMode;
  zoom: number;
  onZoomChange(nextZoom: number, nextMode: CanvasMode): void;
  /** Reports the computed Fit scale whenever viewport or diagram dimensions change so +/- buttons step cleanly from Fit. */
  onFitScaleChange?(scale: number): void;
  /** When true (modal), plain mouse wheel zooms; inline requires Ctrl/Cmd + wheel so chat scrolling is never hijacked. */
  wheelZoomWithoutModifier?: boolean;
  /** Allow fitting tiny diagrams slightly larger in the full-screen modal. */
  allowUpscaleOnFit?: boolean;
  className?: string;
};

/**
 * Scalable, GPU-friendly pan-and-zoom diagram viewport.
 * Renders the Mermaid SVG via a standalone `image/svg+xml` Blob `<img>` (1 DOM node, zero CSS cascade flicker,
 * crisp vector rasterization at 25%–600% zoom) with drag-to-pan and cursor-anchored wheel zoom.
 */
const MermaidCanvas = memo(function MermaidCanvas({
  result,
  mode,
  zoom,
  onZoomChange,
  onFitScaleChange,
  wheelZoomWithoutModifier = false,
  allowUpscaleOnFit = false,
  className,
}: MermaidCanvasProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [dragging, setDragging] = useState(false);
  const [failedBlobUrl, setFailedBlobUrl] = useState<string | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const pendingScrollRef = useRef<{ left: number; top: number } | null>(null);
  const rawId = useId();
  const useBlobImg = Boolean(result.blobUrl) && failedBlobUrl !== result.blobUrl;
  const fallbackInlineSvg = useMemo(
    () => (useBlobImg ? null : scopeSvgIds(result.svg, `m${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`)),
    [useBlobImg, result.svg, rawId],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.round(el.clientWidth);
      const h = Math.round(el.clientHeight);
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitScale = useMemo(() => {
    if (viewportSize.w <= 0) return 1;
    const targetH = allowUpscaleOnFit ? (viewportSize.h > 0 ? viewportSize.h : INLINE_MAX_HEIGHT) : INLINE_MAX_HEIGHT;
    return computeFitScale(viewportSize.w, targetH, result.width, result.height, allowUpscaleOnFit);
  }, [viewportSize.w, viewportSize.h, result.width, result.height, allowUpscaleOnFit]);

  useEffect(() => {
    onFitScaleChange?.(fitScale);
  }, [fitScale, onFitScaleChange]);

  const activeScale = mode === "fit" ? fitScale : zoom;
  const scaledW = Math.max(1, Math.round(result.width * activeScale));
  const scaledH = Math.max(1, Math.round(result.height * activeScale));
  const canPan = viewportSize.w > 0 && (scaledW + CANVAS_PAD * 2 > viewportSize.w + 2 || scaledH + CANVAS_PAD * 2 > viewportSize.h + 2);

  // Apply cursor-anchored scroll adjustment right after the new zoom dimensions commit.
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    const el = viewportRef.current;
    if (!pending || !el) return;
    pendingScrollRef.current = null;
    el.scrollLeft = Math.max(0, pending.left);
    el.scrollTop = Math.max(0, pending.top);
  }, [scaledW, scaledH]);

  const zoomAtPoint = useCallback(
    (nextScaleRaw: number, clientX?: number, clientY?: number) => {
      const el = viewportRef.current;
      const nextScale = clampZoom(nextScaleRaw);
      if (el && activeScale > 0) {
        const rect = el.getBoundingClientRect();
        const px = clientX !== undefined ? clientX - rect.left : rect.width / 2;
        const py = clientY !== undefined ? clientY - rect.top : rect.height / 2;
        const ratio = nextScale / activeScale;
        const contentX = el.scrollLeft + px - CANVAS_PAD;
        const contentY = el.scrollTop + py - CANVAS_PAD;
        pendingScrollRef.current = {
          left: contentX * ratio + CANVAS_PAD - px,
          top: contentY * ratio + CANVAS_PAD - py,
        };
      }
      onZoomChange(nextScale, "custom");
    },
    [activeScale, onZoomChange],
  );

  // Non-passive wheel listener so Ctrl/Cmd+wheel (or modal wheel) zooms smoothly without browser page zoom.
  const wheelStateRef = useLatest({ activeScale, wheelZoomWithoutModifier, zoomAtPoint });
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const { activeScale: cur, wheelZoomWithoutModifier: plainWheel, zoomAtPoint: applyZoom } = wheelStateRef.current;
      if (!plainWheel && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      applyZoom(cur * factor, e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [wheelStateRef]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canPan) return;
    const el = viewportRef.current;
    if (!el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const el = viewportRef.current;
    if (drag?.pointerId !== e.pointerId || !el) return;
    el.scrollLeft = drag.scrollLeft - (e.clientX - drag.startX);
    el.scrollTop = drag.scrollTop - (e.clientY - drag.startY);
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (mode === "fit") {
      const target = fitScale < 0.95 ? 1 : 1.75;
      zoomAtPoint(target, e.clientX, e.clientY);
    } else {
      onZoomChange(fitScale, "fit");
    }
  };

  const inlineHeight =
    !allowUpscaleOnFit && viewportSize.w > 0
      ? Math.max(INLINE_MIN_HEIGHT, Math.min(INLINE_MAX_HEIGHT, Math.round(result.height * fitScale) + CANVAS_PAD * 2))
      : undefined;

  return (
    <div
      ref={viewportRef}
      role="region"
      aria-label="Mermaid diagram viewport"
      data-mermaid-canvas
      tabIndex={canPan ? 0 : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={handleDoubleClick}
      style={{
        contain: "layout style paint",
        ...(inlineHeight !== undefined ? { height: `${inlineHeight}px` } : {}),
      }}
      className={cn("relative overflow-auto rounded-xs select-none", canPan ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in", className)}
    >
      <div
        className="flex min-h-full min-w-full items-center justify-center"
        style={{
          width: `${scaledW + CANVAS_PAD * 2}px`,
          height: `${scaledH + CANVAS_PAD * 2}px`,
          padding: `${CANVAS_PAD}px`,
        }}
      >
        {useBlobImg && result.blobUrl ? (
          <img
            src={result.blobUrl}
            alt="Mermaid diagram"
            width={scaledW}
            height={scaledH}
            draggable={false}
            decoding="async"
            onError={() => setFailedBlobUrl(result.blobUrl)}
            style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
            className="block max-w-none shrink-0"
          />
        ) : (
          <div
            style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
            className="shrink-0 [&_svg]:block [&_svg]:h-full [&_svg]:w-full [&_svg]:max-w-none!"
            // Fallback for environments without URL.createObjectURL or after LRU blob eviction; SVG is sanitized via sanitizeMermaidSvg().
            dangerouslySetInnerHTML={{ __html: fallbackInlineSvg ?? "" }}
          />
        )}
      </div>
    </div>
  );
});

function MermaidZoomDialog(props: { result: MermaidRenderResult; code: string; onClose(): void }) {
  const [mode, setMode] = useState<CanvasMode>("fit");
  const [zoom, setZoom] = useState(1);
  const [fitScale, setFitScale] = useState(1);
  const [copiedSource, copySource] = useCopy();
  const [copiedSvg, copySvg] = useCopy();

  const effectiveScale = mode === "fit" ? fitScale : zoom;
  const effectiveRef = useLatest(effectiveScale);

  const handleZoomChange = useCallback((nextZoom: number, nextMode: CanvasMode) => {
    setZoom(nextZoom);
    setMode(nextMode);
  }, []);

  // Keyboard shortcuts inside the expanded diagram dialog: +/- zoom, 0 Fit, 1 Actual size (100%).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setMode("custom");
        setZoom(clampZoom(effectiveRef.current * ZOOM_STEP));
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        setMode("custom");
        setZoom(clampZoom(effectiveRef.current / ZOOM_STEP));
      } else if (e.key === "0") {
        e.preventDefault();
        setMode("fit");
      } else if (e.key === "1") {
        e.preventDefault();
        setMode("custom");
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [effectiveRef]);

  const zoomLabel = mode === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`;

  return (
    <Dialog
      title="Mermaid diagram"
      width="xl"
      onClose={props.onClose}
      nav={
        <div className="flex flex-wrap items-center gap-1">
          <IconButton
            icon={ZoomOut}
            label="Zoom out"
            size="xs"
            disabled={effectiveScale <= ZOOM_MIN}
            onClick={() => {
              setMode("custom");
              setZoom(clampZoom(effectiveScale / ZOOM_STEP));
            }}
          />
          <Button
            variant="quiet"
            size="xs"
            title={mode === "fit" ? "Set to 100% actual size" : "Fit diagram to window"}
            onClick={() => {
              if (mode === "fit") {
                setMode("custom");
                setZoom(1);
              } else {
                setMode("fit");
              }
            }}
          >
            <span className="min-w-9 text-center font-mono text-xs tabular-nums">{zoomLabel}</span>
          </Button>
          <IconButton
            icon={ZoomIn}
            label="Zoom in"
            size="xs"
            disabled={effectiveScale >= ZOOM_MAX}
            onClick={() => {
              setMode("custom");
              setZoom(clampZoom(effectiveScale * ZOOM_STEP));
            }}
          />
          <Button variant="quiet" size="xs" icon={Minimize2} disabled={mode === "fit"} onClick={() => setMode("fit")}>
            Fit
          </Button>
          <span className="hidden pl-2 text-xs text-fg-3 sm:inline">Scroll to zoom · Drag to pan · Double-click to toggle</span>
          <span className="ml-auto flex items-center gap-1">
            <Button variant="quiet" size="xs" icon={copiedSource ? Check : Copy} title="Copy Mermaid source" onClick={() => copySource(props.code)}>
              {copiedSource ? "Copied" : "Copy"}
            </Button>
            <Button variant="quiet" size="xs" icon={copiedSvg ? Check : Copy} title="Copy SVG markup" onClick={() => copySvg(props.result.svg)}>
              {copiedSvg ? "Copied" : "SVG"}
            </Button>
          </span>
        </div>
      }
    >
      <div className="octo-code-surface overflow-hidden">
        <MermaidCanvas
          result={props.result}
          mode={mode}
          zoom={zoom}
          onZoomChange={handleZoomChange}
          onFitScaleChange={setFitScale}
          wheelZoomWithoutModifier
          allowUpscaleOnFit
          className="h-[72vh] w-full"
        />
      </div>
    </Dialog>
  );
}

const MermaidBlock = memo(function MermaidBlock({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const [view, setView] = useState<ViewMode>("diagram");
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<CanvasMode>("fit");
  const [zoom, setZoom] = useState(1);
  const [fitScale, setFitScale] = useState(1);
  const [copiedSource, copySource] = useCopy();
  const [copiedSvg, copySvg] = useCopy();
  const [rendered, setRendered] = useState<RenderState | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const rootRef = useRef<HTMLDivElement>(null);

  const themeKey = useDocumentThemeKey();
  const cacheKey = mermaidCacheKey(themeKey, code);
  const cachedResult = streaming ? null : (getCachedMermaidResult(code, themeKey) ?? null);

  // Only schedule uncached Mermaid renders when scrolled near the viewport (avoids freezing long chats with many diagrams).
  useEffect(() => {
    if (inView || cachedResult !== null || typeof IntersectionObserver === "undefined") return;
    const el = rootRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [inView, cachedResult]);

  useEffect(() => {
    if (streaming || cachedResult !== null || !inView) return;
    let live = true;
    renderMermaid(code, themeKey).then(
      (result) => {
        if (live) setRendered({ key: cacheKey, code, result });
      },
      (err: unknown) => {
        if (live) setRendered({ key: cacheKey, code, error: formatMermaidError(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [streaming, cachedResult, inView, code, themeKey, cacheKey]);

  const handleZoomChange = useCallback((nextZoom: number, nextMode: CanvasMode) => {
    setZoom(nextZoom);
    setMode(nextMode);
  }, []);

  const exactResult = cachedResult ?? (rendered?.key === cacheKey ? (rendered.result ?? null) : null);
  // Keep showing the previous theme's diagram for the same source while re-rendering after a theme switch (no flash).
  const displayResult = exactResult ?? (rendered?.code === code ? (rendered.result ?? null) : null);
  const error = cachedResult ? null : rendered?.key === cacheKey ? (rendered.error ?? null) : null;
  const rendering = !streaming && inView && exactResult === null && error === null;

  const activeDiagram = !streaming && error === null && view === "diagram" ? displayResult : null;
  const effectiveScale = mode === "fit" ? fitScale : zoom;
  const zoomLabel = mode === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`;

  return (
    <div ref={rootRef} className="octo-code-surface my-3 overflow-hidden p-card" style={{ contain: "layout style" }}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-3">mermaid</span>
        {streaming && <span className="text-xs text-fg-3">Waiting for diagram…</span>}
        {rendering && !displayResult && <Spinner size="xs" className="text-fg-3" />}
        <span className="-my-0.5 ml-auto flex flex-wrap items-center gap-1">
          {activeDiagram !== null && (
            <>
              <IconButton
                icon={ZoomOut}
                label="Zoom out"
                size="xs"
                disabled={effectiveScale <= ZOOM_MIN}
                onClick={() => {
                  setMode("custom");
                  setZoom(clampZoom(effectiveScale / ZOOM_STEP));
                }}
              />
              <Button
                variant="quiet"
                size="xs"
                title={mode === "fit" ? "Set to 100% actual size (or double-click diagram)" : "Fit diagram to width"}
                onClick={() => {
                  if (mode === "fit") {
                    setMode("custom");
                    setZoom(1);
                  } else {
                    setMode("fit");
                  }
                }}
              >
                <span className="min-w-8 text-center font-mono text-xs tabular-nums">{zoomLabel}</span>
              </Button>
              <IconButton
                icon={ZoomIn}
                label="Zoom in"
                size="xs"
                disabled={effectiveScale >= ZOOM_MAX}
                onClick={() => {
                  setMode("custom");
                  setZoom(clampZoom(effectiveScale * ZOOM_STEP));
                }}
              />
            </>
          )}
          {!streaming && error === null && displayResult !== null && (
            <Segmented<ViewMode> size="xs" label="Mermaid view" options={VIEW_OPTIONS} value={view} onChange={(next) => setView(next)} />
          )}
          <Button variant="quiet" size="xs" icon={copiedSource ? Check : Copy} title="Copy Mermaid source" onClick={() => copySource(code)}>
            {copiedSource ? "Copied" : "Copy"}
          </Button>
          {activeDiagram !== null && (
            <>
              <Button variant="quiet" size="xs" icon={copiedSvg ? Check : Copy} title="Copy SVG markup" onClick={() => copySvg(activeDiagram.svg)}>
                {copiedSvg ? "Copied" : "SVG"}
              </Button>
              <IconButton icon={Maximize2} label="Expand diagram" size="xs" onClick={() => setExpanded(true)} />
            </>
          )}
        </span>
      </div>

      {error && (
        <Notice tone="error" className="mb-2">
          {error} Showing source.
        </Notice>
      )}

      {activeDiagram !== null ? (
        <MermaidCanvas result={activeDiagram} mode={mode} zoom={zoom} onZoomChange={handleZoomChange} onFitScaleChange={setFitScale} className="w-full" />
      ) : (
        <pre tabIndex={0} className="octo-code overflow-x-auto rounded-xs font-mono text-xs leading-5">
          <code>{code}</code>
        </pre>
      )}

      <Presence show={expanded && displayResult !== null}>
        {displayResult !== null && <MermaidZoomDialog result={displayResult} code={code} onClose={() => setExpanded(false)} />}
      </Presence>
    </div>
  );
});

export default MermaidBlock;
