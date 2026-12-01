import type { Bot, BotLibraryItem, BotLibraryKind } from "@octo/agent-client";
import { Check, Copy, ExternalLink, FileText, Image as ImageIcon, LayoutDashboard, Link2, Pin, PinOff, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, formatRelative } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { useBots } from "../../state/bots";
import type { TabId } from "../../state/workspace/layout";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { FilterTabs, type Filter } from "../primitives/FilterTabs";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { IconMenu } from "../primitives/IconMenu";
import { MoreRow } from "../primitives/InfoList";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { PanelBody, PanelEmpty, PanelFilters } from "../primitives/Panel";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Markdown } from "../shared/Markdown";
import {
  countLibraryFilters,
  formatByteSize,
  groupLibraryItems,
  isHtmlLibraryItem,
  LIBRARY_GROUP_PAGE_SIZE,
  type LibraryFilter,
  type LibraryGroupKey,
} from "./libraryGroups";

export type BotLibraryTabProps = {
  bot: Bot;
  library: BotLibraryItem[];
  tab?: TabId | undefined;
  onOpenMedia(item: { src: string; title: string; subtitle?: string }): void;
};

const KIND_ICON: Record<BotLibraryKind, typeof FileText> = {
  media: ImageIcon,
  file: FileText,
  page: LayoutDashboard,
  link: Link2,
};

const KIND_LABEL: Record<BotLibraryKind, string> = {
  media: "Media",
  file: "File",
  page: "Page",
  link: "Link",
};

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 32) return true;
  }
  return false;
}

function isHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  return !hasControlChars(trimmed) && /^https?:\/\//i.test(trimmed);
}

/** Allow only http(s), raster data:image/ (blocking SVG), or relative paths (reject javascript:, data:text/html, protocol-relative //, etc.). */
export function isSafeMediaUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif);/i.test(trimmed)) return true;
  if (trimmed.startsWith("//")) return false;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}

function previewMarkdownFor(item: BotLibraryItem): string | null {
  if (isHtmlLibraryItem(item)) return null;
  if (!item.preview_text) return null;
  const trimmed = item.preview_text.trim();
  return trimmed || null;
}

function LibraryHtmlPreview(props: { html: string; title: string }) {
  return (
    <iframe
      title={`${props.title} preview`}
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={props.html}
      className="min-h-[20rem] w-full rounded-md border border-line bg-white"
    />
  );
}

function LibraryPreviewDialog(props: { item: BotLibraryItem; busy: boolean; onClose(): void; onTogglePin(): void; onDelete(): void }) {
  const { item, busy, onClose, onTogglePin, onDelete } = props;
  const [copied, copy] = useCopy();
  const markdown = previewMarkdownFor(item);
  const external = isHttpUrl(item.path_or_url);

  return (
    <Dialog
      title={item.title}
      description={`${KIND_LABEL[item.kind]}${item.size_bytes > 0 ? ` · ${formatByteSize(item.size_bytes)}` : ""}${item.mime_type ? ` · ${item.mime_type}` : ""}`}
      width="lg"
      reading
      onClose={onClose}
      footer={
        <>
          <Button variant="danger" size="sm" icon={Trash2} disabled={busy} className="min-[421px]:mr-auto" onClick={onDelete}>
            Delete
          </Button>
          <Button variant="secondary" size="sm" icon={item.pinned ? PinOff : Pin} disabled={busy} onClick={onTogglePin}>
            {item.pinned ? "Unpin" : "Pin"}
          </Button>
          {external && (
            <Button variant="primary" size="sm" icon={ExternalLink} onClick={() => window.open(item.path_or_url, "_blank", "noopener,noreferrer")}>
              Open URL
            </Button>
          )}
        </>
      }
    >
      <div data-library-preview className="flex flex-col gap-3">
        <div className="octo-code-surface flex min-h-ctl-md min-w-0 items-center gap-2 py-1 pr-1 pl-3">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2" title={item.path_or_url}>
            {item.path_or_url}
          </code>
          <IconButton icon={copied ? Check : Copy} size="xs" label={copied ? "Copied" : "Copy path or URL"} onClick={() => copy(item.path_or_url)} />
        </div>

        {isHtmlLibraryItem(item) && item.preview_text ? (
          <div className="border-t border-line pt-3">
            <LibraryHtmlPreview html={item.preview_text} title={item.title} />
          </div>
        ) : markdown ? (
          <div className="border-t border-line pt-3">
            <Markdown text={markdown} />
          </div>
        ) : (
          <div className="border-t border-line pt-3">
            <p className="text-sm text-fg-2">No inline text preview is available for this item.</p>
            <p className="mt-1 font-mono text-xs break-all text-fg-3">{item.path_or_url}</p>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Library tab of a Bot: non-scrolling `PanelFilters` bar over recency-grouped artifacts with media lightbox and Markdown preview. */
export function BotLibraryTab(props: BotLibraryTabProps) {
  const { bot, library, tab, onOpenMedia } = props;
  const bots = useBots();
  const ws = useOptionalWorkspace();
  const paused = Boolean(tab && ws && !ws.isVisible(tab));
  const now = useNow(true, CLOCK_MINUTE_MS, paused);

  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [expanded, setExpanded] = useState<Partial<Record<LibraryGroupKey, boolean>>>({});
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const counts = useMemo(() => countLibraryFilters(library), [library]);
  const groups = useMemo(() => groupLibraryItems(library, filter, now), [library, filter, now]);
  const previewItem = previewId ? (library.find((item) => item.id === previewId) ?? null) : null;

  const filterOptions: readonly Filter<LibraryFilter>[] = [
    { id: "all", label: "All", count: counts.all },
    { id: "media", label: "Media", count: counts.media },
    { id: "file", label: "Files", count: counts.file },
    { id: "page", label: "Pages", count: counts.page },
    { id: "pinned", label: "Pinned", count: counts.pinned },
  ];

  const openItem = (item: BotLibraryItem) => {
    if (item.kind === "media") {
      const src = item.preview_url || item.path_or_url;
      if (isSafeMediaUrl(src)) {
        onOpenMedia({
          src,
          title: item.title,
          subtitle: item.path_or_url,
        });
        return;
      }
    }
    setPreviewId(item.id);
  };

  const togglePin = async (item: BotLibraryItem) => {
    setBusyId(item.id);
    setError(null);
    try {
      await bots.updateLibraryItem(bot.id, item.id, { pinned: !item.pinned });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const removeItem = async (item: BotLibraryItem) => {
    setBusyId(item.id);
    setError(null);
    try {
      await bots.deleteLibraryItem(bot.id, item.id);
      if (previewId === item.id) setPreviewId(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const buildMenuItems = (item: BotLibraryItem): MenuItem[] => [
    {
      id: "open",
      label: "Open",
      icon: item.kind === "media" ? ImageIcon : ExternalLink,
      run: () => openItem(item),
    },
    {
      id: "pin",
      label: item.pinned ? "Unpin" : "Pin",
      icon: item.pinned ? PinOff : Pin,
      run: () => void togglePin(item),
    },
    { id: "sep", separator: true },
    {
      id: "delete",
      label: "Delete",
      icon: Trash2,
      run: () => void removeItem(item),
    },
  ];

  return (
    <div data-bot-library className="flex h-full min-h-0 flex-1 flex-col">
      {library.length > 0 && (
        <PanelFilters className="border-b border-line">
          <div data-library-filters className="mx-auto w-full max-w-settings-page min-w-0 px-4 max-sm:px-2">
            <FilterTabs<LibraryFilter> label="Library filter" bare options={filterOptions} value={filter} onChange={setFilter} />
          </div>
        </PanelFilters>
      )}

      {library.length === 0 ? (
        <PanelEmpty title="No library items yet">Files, screenshots, and pages saved by {bot.name} appear here.</PanelEmpty>
      ) : groups.length === 0 ? (
        <PanelEmpty
          title="No matching items"
          actions={
            <Button variant="quiet" size="sm" onClick={() => setFilter("all")}>
              Show all
            </Button>
          }
        >
          No items match this filter.
        </PanelEmpty>
      ) : (
        <PanelBody fade className="min-h-0 flex-1">
          <div className="mx-auto flex w-full max-w-settings-page flex-col gap-3 px-4 pt-3 pb-6 max-sm:px-2 max-sm:pt-1">
            {error && (
              <div className="px-2">
                <Notice tone="error" form="line">
                  {error}
                </Notice>
              </div>
            )}

            {groups.map((group) => {
              const isExpanded = expanded[group.key] === true;
              const visible = isExpanded ? group.items : group.items.slice(0, LIBRARY_GROUP_PAGE_SIZE);
              const hiddenCount = group.items.length - visible.length;
              return (
                <section key={group.key} className="flex flex-col gap-0.5">
                  <SectionHeader as="h3" inset line="tight" aside={<span className="text-xs text-fg-3 tabular-nums">{group.items.length}</span>}>
                    {group.label}
                  </SectionHeader>
                  {visible.map((item) => {
                    const metaParts = [item.size_bytes > 0 ? formatByteSize(item.size_bytes) : null, formatRelative(item.created_at, now)].filter(Boolean);
                    const safeThumb = item.kind === "media" && item.preview_url && isSafeMediaUrl(item.preview_url) ? item.preview_url : null;
                    const leading = safeThumb ? (
                      <img src={safeThumb} alt="" className="size-4 shrink-0 rounded-xs object-cover ring-1 ring-line" />
                    ) : (
                      <Glyph icon={KIND_ICON[item.kind]} size={14} className="text-fg-3" />
                    );

                    return (
                      <div key={item.id} data-library-item={item.id}>
                        <ListRow
                          size="lg"
                          leading={leading}
                          title={item.title}
                          description={metaParts.join(" · ")}
                          meta={item.pinned ? <Glyph icon={Pin} size={14} className="text-fg-3" /> : undefined}
                          onClick={() => openItem(item)}
                          trailing={<IconMenu size="xs" label={`More actions for ${item.title}`} items={buildMenuItems(item)} />}
                        />
                      </div>
                    );
                  })}
                  {group.items.length > LIBRARY_GROUP_PAGE_SIZE && (
                    <MoreRow
                      slot
                      expanded={isExpanded}
                      label={isExpanded ? "Show less" : `Show more (${hiddenCount})`}
                      onClick={() => setExpanded((prev) => ({ ...prev, [group.key]: !isExpanded }))}
                    />
                  )}
                </section>
              );
            })}
          </div>
        </PanelBody>
      )}

      <Presence show={previewItem !== null}>
        {previewItem && (
          <LibraryPreviewDialog
            item={previewItem}
            busy={busyId === previewItem.id}
            onClose={() => setPreviewId(null)}
            onTogglePin={() => void togglePin(previewItem)}
            onDelete={() => void removeItem(previewItem)}
          />
        )}
      </Presence>
    </div>
  );
}
