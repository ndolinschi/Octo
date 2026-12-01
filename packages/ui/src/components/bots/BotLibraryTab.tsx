import type { Bot, BotLibraryItem, BotLibraryKind } from "@octo/agent-client";
import { ExternalLink, FileText, Image as ImageIcon, Info, LayoutDashboard, Link2, Pin, PinOff, Trash2 } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, formatRelative } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { usePhone } from "../../lib/phone";
import { useBots } from "../../state/bots";
import type { TabId } from "../../state/workspace/layout";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { CommandLine } from "../primitives/CommandLine";
import { Dialog } from "../primitives/Dialog";
import { FilterTabs, type Filter } from "../primitives/FilterTabs";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { IconMenu } from "../primitives/IconMenu";
import { MoreRow } from "../primitives/InfoList";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { Panel, PanelBody, PanelEmpty, PanelFilters } from "../primitives/Panel";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { SkeletonList } from "../primitives/Skeleton";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";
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
  loading?: boolean | undefined;
  loadError?: string | null | undefined;
  onRetry?: (() => void) | undefined;
  tab?: TabId | undefined;
  views?: ReactNode;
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
  const [confirmDelete, setConfirmDelete] = useState(false);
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
        confirmDelete ? (
          <>
            <p className="basis-full text-sm text-fg-2 max-[420px]:order-last max-[420px]:basis-auto sm:flex-1 sm:basis-0">
              Delete <span className="text-fg">{item.title}</span> from this bot&apos;s library?
            </p>
            <Button variant="quiet" disabled={busy} onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" autoFocus loading={busy} disabled={busy} onClick={onDelete}>
              Delete item
            </Button>
          </>
        ) : (
          <>
            <Button variant="quiet" icon={Trash2} disabled={busy} className="min-[421px]:mr-auto" onClick={() => setConfirmDelete(true)}>
              Delete
            </Button>
            <Button variant="secondary" icon={item.pinned ? PinOff : Pin} disabled={busy} onClick={onTogglePin}>
              {item.pinned ? "Unpin" : "Pin"}
            </Button>
            {external && (
              <Button variant="primary" icon={ExternalLink} onClick={() => window.open(item.path_or_url, "_blank", "noopener,noreferrer")}>
                Open URL
              </Button>
            )}
          </>
        )
      }
    >
      <div data-library-preview className="flex flex-col gap-3">
        <CommandLine command={item.path_or_url} label="path or URL" />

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
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Library tab of a Bot: standard `Panel` frame with `PanelFilters` over recency-grouped artifacts, media lightbox, and Markdown preview. */
export function BotLibraryTab(props: BotLibraryTabProps) {
  const { bot, library, loading = false, loadError, onRetry, tab, views, onOpenMedia } = props;
  const bots = useBots();
  const ws = useOptionalWorkspace();
  const phone = usePhone();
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

  const countLabel = !loading && library.length > 0 ? `${library.length} ${library.length === 1 ? "item" : "items"}` : undefined;
  const noticeNode =
    error || (loadError && library.length > 0) ? (
      <Notice
        tone="error"
        form="line"
        {...(loadError && onRetry
          ? {
              action: (
                <Button variant="quiet" size="sm" onClick={onRetry}>
                  Try again
                </Button>
              ),
            }
          : {})}
      >
        {error ?? loadError}
      </Notice>
    ) : undefined;

  const filtersNode =
    !loading && library.length > 0 ? (
      <PanelFilters className={PANEL_COLUMN}>
        <div data-library-filters className="min-w-0 flex-1">
          <FilterTabs<LibraryFilter> label="Library filter" bare options={filterOptions} value={filter} onChange={setFilter} />
        </div>
      </PanelFilters>
    ) : undefined;

  return (
    <div data-bot-library className="flex h-full min-h-0 flex-1 flex-col">
      <Panel
        name="bot-library"
        title={`${bot.name} — ${BOT_SECTION_TABS.library.label}`}
        lead={phone ? undefined : <IconButton icon={Info} size="sm" label={BOT_SECTION_TABS.library.purpose} className="text-fg-3" />}
        meta={countLabel}
        notice={noticeNode}
        filters={filtersNode}
        views={views}
        column="measure"
      >
        {loading && library.length === 0 ? (
          <PanelBody>
            <div className={PANEL_COLUMN}>
              <SkeletonList count={5} size="lg" twoLine />
            </div>
          </PanelBody>
        ) : loadError && library.length === 0 ? (
          <PanelEmpty
            title="Could not load library"
            actions={
              onRetry ? (
                <Button variant="quiet" size="sm" onClick={onRetry}>
                  Try again
                </Button>
              ) : undefined
            }
          >
            {loadError}
          </PanelEmpty>
        ) : library.length === 0 ? (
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
          <PanelBody fade>
            <div className={cn("flex flex-col gap-3", PANEL_COLUMN)}>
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
      </Panel>

      <Presence show={previewItem !== null}>
        {previewItem && (
          <LibraryPreviewDialog
            key={previewItem.id}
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
