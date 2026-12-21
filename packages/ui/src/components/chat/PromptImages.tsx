import type { ContentBlock } from "@octo/agent-client";
import { useEffect, useState } from "react";
import { Dialog } from "../primitives/Dialog";
import { Presence } from "../primitives/Presence";
import { Skeleton } from "../primitives/Skeleton";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";

export type ImageBlock = Extract<ContentBlock, { type: "image" }>;

/** One attachment's bytes as an object URL (fetched once, revoked when the thumbnail goes); null while loading or after a failure. */
function useAttachmentUrl(id: string): { url: string | null; failed: boolean } {
  const bridge = useAppBridge();
  const { projectId } = useProject();
  const key = `${projectId}\0${id}`;
  const [state, setState] = useState<{ key: string; bridge: typeof bridge; url: string | null; failed: boolean }>({
    key,
    bridge,
    url: null,
    failed: false,
  });
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    if (!bridge.fetchAttachment) return;
    bridge.fetchAttachment(projectId, id).then(
      (res) => {
        if (!alive) return;
        made = URL.createObjectURL(new Blob([res.data], { type: res.type }));
        setState({ key, bridge, url: made, failed: false });
      },
      () => alive && setState({ key, bridge, url: null, failed: true }),
    );
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [bridge, projectId, id, key]);
  if (!bridge.fetchAttachment) return { url: null, failed: true };
  if (state.key !== key || state.bridge !== bridge) return { url: null, failed: false };
  return { url: state.url, failed: state.failed };
}

/** The images a user message carried (B12): thumbnails that open a preview. */
export function PromptImages({ blocks }: { blocks: ImageBlock[] }) {
  const [open, setOpen] = useState<{ block: ImageBlock; url: string } | null>(null);
  const activeOpen = open && blocks.some((b) => b.attachment_id === open.block.attachment_id) ? open : null;
  return (
    <>
      <ul data-prompt-images aria-label="Attached images" className="mt-2 flex flex-wrap gap-2">
        {blocks.map((b) => (
          <li key={b.attachment_id}>
            <Thumb block={b} onOpen={(url) => setOpen({ block: b, url })} />
          </li>
        ))}
      </ul>
      <Presence show={activeOpen !== null}>
        {activeOpen && (
          <Dialog
            title={activeOpen.block.name ?? "Image"}
            description={`${activeOpen.block.width} × ${activeOpen.block.height}`}
            width="lg"
            onClose={() => setOpen(null)}
          >
            <Preview block={activeOpen.block} url={activeOpen.url} />
          </Dialog>
        )}
      </Presence>
    </>
  );
}

function Thumb({ block, onOpen }: { block: ImageBlock; onOpen(url: string): void }) {
  const { url, failed } = useAttachmentUrl(block.attachment_id);
  const label = `${block.name ?? "Image"}, ${block.width} by ${block.height}`;
  if (failed) return <span className="text-xs opacity-80">{block.name ?? "Image"} could not be loaded</span>;
  return (
    // A bare button, not `Button size="lg"`: that fixes the height at 40px (`h-ctl-lg`, which a later `h-auto` does not beat), so a
    // 96px thumbnail overflowed it upwards over the message text. The thumbnail sizes the control.
    <button
      type="button"
      aria-label={`Open ${label}`}
      title={label}
      onClick={() => url && onOpen(url)}
      disabled={url === null}
      className="touch-hit inline-flex shrink-0 press rounded-sm hover:opacity-90 disabled:pointer-events-none"
    >
      {url ? (
        <img src={url} alt="" className="max-h-24 max-w-40 rounded-sm border border-line object-cover" />
      ) : (
        <Skeleton shape="block" className="h-20 w-28" />
      )}
    </button>
  );
}

function Preview({ block, url }: { block: ImageBlock; url: string }) {
  return <img src={url} alt={block.name ?? "Attached image"} className="mx-auto max-h-[70vh] max-w-full rounded-sm object-contain" />;
}
