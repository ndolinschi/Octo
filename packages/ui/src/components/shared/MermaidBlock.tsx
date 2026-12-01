import { Check, Copy, Maximize2, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useCopy } from "../../lib/hooksMore";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Segmented, type Segment } from "../primitives/Segmented";
import { Spinner } from "../primitives/Status";
import { formatMermaidError, getCachedMermaidSvg, mermaidCacheKey, renderMermaid, scopeSvgIds, useDocumentThemeKey } from "./mermaidRuntime";

type ViewMode = "diagram" | "source";

const VIEW_OPTIONS: readonly Segment<ViewMode>[] = [
  { id: "diagram", label: "Diagram" },
  { id: "source", label: "Source" },
];

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.25;

type RenderState = { key: string; code: string; svg: string; error?: undefined } | { key: string; code: string; svg?: undefined; error: string };

function clampZoom(next: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(next * 100) / 100));
}

function MermaidZoomDialog(props: { svg: string; code: string; onClose(): void }) {
  const [zoom, setZoom] = useState(1);
  const [copiedSource, copySource] = useCopy();
  const [copiedSvg, copySvg] = useCopy();
  const rawId = useId();
  const modalSvg = useMemo(() => scopeSvgIds(props.svg, `m${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`), [props.svg, rawId]);

  const zoomPct = Math.round(zoom * 100);

  return (
    <Dialog
      title="Mermaid diagram"
      width="xl"
      onClose={props.onClose}
      nav={
        <div className="flex flex-wrap items-center gap-1">
          <IconButton icon={ZoomOut} label="Zoom out" size="xs" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))} />
          <span className="min-w-10 text-center font-mono text-xs text-fg-2 tabular-nums">{zoomPct}%</span>
          <IconButton icon={ZoomIn} label="Zoom in" size="xs" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))} />
          <Button variant="quiet" size="xs" icon={RotateCcw} disabled={zoom === 1} onClick={() => setZoom(1)}>
            Reset
          </Button>
          <span className="ml-auto flex items-center gap-1">
            <Button variant="quiet" size="xs" icon={copiedSource ? Check : Copy} title="Copy Mermaid source" onClick={() => copySource(props.code)}>
              {copiedSource ? "Copied" : "Copy"}
            </Button>
            <Button variant="quiet" size="xs" icon={copiedSvg ? Check : Copy} title="Copy SVG markup" onClick={() => copySvg(props.svg)}>
              {copiedSvg ? "Copied" : "SVG"}
            </Button>
          </span>
        </div>
      }
    >
      <div className="octo-code-surface overflow-auto p-card">
        <div
          className="mx-auto [&_svg]:block [&_svg]:h-auto [&_svg]:w-full [&_svg]:max-w-none!"
          style={{ width: `${zoomPct}%` }}
          // SVG is sanitized via sanitizeMermaidSvg() after mermaid's strict securityLevel.
          dangerouslySetInnerHTML={{ __html: modalSvg }}
        />
      </div>
    </Dialog>
  );
}

export default function MermaidBlock({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const [view, setView] = useState<ViewMode>("diagram");
  const [expanded, setExpanded] = useState(false);
  const [copiedSource, copySource] = useCopy();
  const [copiedSvg, copySvg] = useCopy();
  const [rendered, setRendered] = useState<RenderState | null>(null);
  const rawId = useId();

  const themeKey = useDocumentThemeKey();
  const cacheKey = mermaidCacheKey(themeKey, code);
  const cachedSvg = streaming ? null : (getCachedMermaidSvg(code, themeKey) ?? null);

  useEffect(() => {
    if (streaming || cachedSvg !== null) return;
    let live = true;
    renderMermaid(code, themeKey).then(
      (svg) => {
        if (live) setRendered({ key: cacheKey, code, svg });
      },
      (err: unknown) => {
        if (live) setRendered({ key: cacheKey, code, error: formatMermaidError(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [streaming, cachedSvg, code, themeKey, cacheKey]);

  const exactSvg = cachedSvg ?? (rendered?.key === cacheKey ? (rendered.svg ?? null) : null);
  // Keep showing the previous theme's SVG for the same source while re-rendering after a theme switch (no flash).
  const displaySvg = exactSvg ?? (rendered?.code === code ? (rendered.svg ?? null) : null);
  const error = cachedSvg ? null : rendered?.key === cacheKey ? (rendered.error ?? null) : null;
  const rendering = !streaming && exactSvg === null && error === null;

  const scopedSvg = useMemo(() => (displaySvg ? scopeSvgIds(displaySvg, `b${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`) : null), [displaySvg, rawId]);

  const showDiagram = !streaming && error === null && view === "diagram" && scopedSvg !== null;

  return (
    <div className="octo-code-surface my-3 overflow-hidden p-card">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-fg-3">mermaid</span>
        {streaming && <span className="text-xs text-fg-3">Waiting for diagram…</span>}
        {rendering && !displaySvg && <Spinner size="xs" className="text-fg-3" />}
        <span className="-my-0.5 ml-auto flex flex-wrap items-center gap-1">
          {!streaming && error === null && displaySvg !== null && (
            <Segmented<ViewMode> size="xs" label="Mermaid view" options={VIEW_OPTIONS} value={view} onChange={(next) => setView(next)} />
          )}
          <Button variant="quiet" size="xs" icon={copiedSource ? Check : Copy} title="Copy Mermaid source" onClick={() => copySource(code)}>
            {copiedSource ? "Copied" : "Copy"}
          </Button>
          {showDiagram && displaySvg !== null && (
            <>
              <Button variant="quiet" size="xs" icon={copiedSvg ? Check : Copy} title="Copy SVG markup" onClick={() => copySvg(displaySvg)}>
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

      {showDiagram ? (
        <div className="max-w-full overflow-x-auto py-2">
          <div
            className="mx-auto flex w-fit max-w-full justify-center [&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full"
            // SVG is sanitized via sanitizeMermaidSvg() after mermaid's strict securityLevel.
            dangerouslySetInnerHTML={{ __html: scopedSvg }}
          />
        </div>
      ) : (
        <pre className="octo-code overflow-x-auto rounded-xs font-mono text-xs leading-5">
          <code>{code}</code>
        </pre>
      )}

      <Presence show={expanded && displaySvg !== null}>
        {displaySvg !== null && <MermaidZoomDialog svg={displaySvg} code={code} onClose={() => setExpanded(false)} />}
      </Presence>
    </div>
  );
}
