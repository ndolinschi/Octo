import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../lib/format";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";

export type { ImageChip } from "./addImages";
import type { ImageChip } from "./addImages";

/**
 * B12: the images of the message being written. Each is scaled in the browser (`lib/images`), shown at once as a chip with a
 * thumbnail and its size, and uploaded in the background (`uploadAttachment`); sending carries the ids of the ready ones.
 */
export function useImages() {
  const bridge = useAppBridge();
  const { projectId } = useProject();
  const [images, setImages] = useState<ImageChip[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const urls = useRef(new Map<string, string>());
  const mounted = useRef(true);
  const count = useRef(0);
  count.current = images.length;

  useEffect(() => {
    mounted.current = true;
    const all = urls.current;
    return () => {
      mounted.current = false;
      for (const u of all.values()) URL.revokeObjectURL(u);
      all.clear();
    };
  }, []);

  const patch = useCallback((id: string, change: Partial<ImageChip>) => setImages((cur) => cur.map((i) => (i.id === id ? { ...i, ...change } : i))), []);

  const add = useCallback(
    (files: readonly File[]) => {
      // The work of adding pictures loads with the first one (its own chunk).
      void import("./addImages").then(
        (m) => {
          if (mounted.current) m.addImages(files, { bridge, projectId, count, urls, setImages, setNote, patch });
        },
        (e: unknown) => {
          if (mounted.current) setNote(`Couldn't add the images: ${errorMessage(e)}. Try again.`);
        },
      );
    },
    [bridge, projectId, patch],
  );

  const remove = useCallback((id: string) => {
    const url = urls.current.get(id);
    if (url) {
      urls.current.delete(id);
      URL.revokeObjectURL(url);
    }
    setImages((cur) => cur.filter((i) => i.id !== id));
    setNote(null);
  }, []);
  const clear = useCallback(() => {
    for (const u of urls.current.values()) URL.revokeObjectURL(u);
    urls.current.clear();
    setImages([]);
    setNote(null);
  }, []);
  const ready = images.flatMap((i) => (i.state === "ready" && i.attachmentId ? [i.attachmentId] : []));
  const busy = images.some((i) => i.state === "working");
  return { images, note, dismissNote: () => setNote(null), add, remove, clear, ready, busy };
}
