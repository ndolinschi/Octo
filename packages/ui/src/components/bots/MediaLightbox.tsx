import { Download, ExternalLink, ZoomIn, ZoomOut } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/cn";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Glyph } from "../primitives/Glyph";
import { Presence } from "../primitives/Presence";
import { ScrollArea } from "../primitives/ScrollArea";
import { isSafeMediaUrl } from "./BotLibraryTab";

export type LightboxMedia = {
  src: string;
  title: string;
  subtitle?: string;
};

function downloadNameFor(title: string): string {
  const clean = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "attachment";
}

function LightboxDialog({ media, onClose }: { media: LightboxMedia; onClose(): void }) {
  const [zoomed, setZoomed] = useState(false);
  const safeSrc = isSafeMediaUrl(media.src) ? media.src.trim() : null;

  return (
    <Dialog
      title={media.title}
      {...(media.subtitle ? { description: media.subtitle } : {})}
      width="xl"
      onClose={onClose}
      footer={
        <>
          {safeSrc && (
            <>
              <Button variant="quiet" size="sm" icon={zoomed ? ZoomOut : ZoomIn} pressed={zoomed} onClick={() => setZoomed((z) => !z)}>
                {zoomed ? "Fit view" : "Zoom 100%"}
              </Button>
              <a
                href={safeSrc}
                download={downloadNameFor(media.title)}
                target="_blank"
                rel="noopener noreferrer"
                className="touch-hit inline-flex h-ctl-sm shrink-0 press items-center justify-center gap-1.5 rounded-sm border border-line-strong px-2.5 text-sm whitespace-nowrap text-fg hover:bg-hover"
              >
                <Glyph icon={Download} size={14} />
                Download
              </a>
              <a
                href={safeSrc}
                target="_blank"
                rel="noopener noreferrer"
                className="touch-hit inline-flex h-ctl-sm shrink-0 press items-center justify-center gap-1.5 rounded-sm px-2 text-sm whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg"
              >
                <Glyph icon={ExternalLink} size={14} />
                Open
              </a>
            </>
          )}
          <Button variant="primary" size="sm" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div data-media-lightbox="" className="flex flex-col gap-2">
        <ScrollArea
          axis="both"
          className={cn(
            "flex max-h-[68dvh] min-h-48 rounded-lg border border-line bg-window p-2",
            zoomed ? "items-start justify-start" : "items-center justify-center",
          )}
        >
          {safeSrc ? (
            <img
              src={safeSrc}
              alt={media.title}
              referrerPolicy="no-referrer"
              className={cn("rounded-md transition-all duration-fast", zoomed ? "max-w-none" : "max-h-[64dvh] max-w-full object-contain")}
            />
          ) : (
            <p className="text-sm text-fg-3">Preview unavailable for this media source.</p>
          )}
        </ScrollArea>
      </div>
    </Dialog>
  );
}

/**
 * Accessible Dialog-based full-screen image/media viewer with title, subtitle, zoom toggle, download link, and Escape handling.
 */
export function MediaLightbox(props: { media: LightboxMedia | null; onClose(): void }) {
  return <Presence show={props.media !== null}>{props.media && <LightboxDialog key={props.media.src} media={props.media} onClose={props.onClose} />}</Presence>;
}
