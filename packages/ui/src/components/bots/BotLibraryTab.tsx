import type { Bot, BotLibraryItem, BotLibraryKind } from "@octo/agent-client";
import { Check, Copy, ExternalLink, FileText, Image as ImageIcon, LayoutDashboard, Link2, Pin, PinOff, Trash2 } from "lucide-react";
import { useState } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, formatRelative } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { Dialog } from "../primitives/Dialog";
import { EmptyState } from "../primitives/EmptyState";
import { FilterTabs, type Filter } from "../primitives/FilterTabs";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { IconMenu } from "../primitives/IconMenu";
import { MoreRow } from "../primitives/InfoList";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Markdown } from "../shared/Markdown";
import { countLibraryFilters, formatByteSize, groupLibraryItems, LIBRARY_GROUP_PAGE_SIZE, type LibraryFilter, type LibraryGroupKey } from "./libraryGroups";

export type BotLibraryTabProps = {
  bot: Bot;
  library: BotLibraryItem[];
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

/** Allow only http(s), data:image/, or relative paths (reject javascript:, data:text/html, protocol-relative //, etc.). */
function isSafeMediaUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\//i.test(trimmed)) return true;
  if (trimmed.startsWith("//")) return false;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}

function previewMarkdownFor(item: BotLibraryItem): string | null {
  if (!item.preview_text) return null;
  const trimmed = item.preview_text.trim();
  if (!trimmed) return null;
  if (item.mime_type === "text/html" || trimmed.startsWith("<!doctype") || trimmed.startsWith("<html")) {
    return `\`\`\`html\n${item.preview_text}\n\`\`\``;
  }
  return item.preview_text;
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
          <Button
            variant="quiet"
            size="sm"
            icon={Trash2}
            disabled={busy}
            className="text-err! hover:text-err! min-[421px]:mr-auto min-[421px]:-ml-3"
            onClick={onDelete}
          >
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

        {markdown ? (
          <Card surface="raised" padding="lg">
            <Markdown text={markdown} />
          </Card>
        ) : (
          <Card surface="raised" padding="md">
            <p className="text-sm text-fg-2">No inline text preview is available for this item.</p>
            <p className="mt-1 font-mono text-xs break-all text-fg-3">{item.path_or_url}</p>
          </Card>
        )}
      </div>
    </Dialog>
  );
}

/** Library tab of the Bot Inspector: filterable, recency-grouped artifacts with media lightbox and Markdown preview. */
export function BotLibraryTab(props: BotLibraryTabProps) {
  const { bot, library, onOpenMedia } = props;
  const bots = useBots();
  const now = useNow(true, CLOCK_MINUTE_MS);

  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [expanded, setExpanded] = useState<Partial<Record<LibraryGroupKey, boolean>>>({});
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const counts = countLibraryFilters(library);
  const groups = groupLibraryItems(library, filter, now);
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
    <div data-bot-library className="flex flex-col gap-3 px-pane pt-2 pb-4">
      <div data-library-filters>
        <FilterTabs<LibraryFilter> label="Library filter" bare options={filterOptions} value={filter} onChange={setFilter} />
      </div>

      {error && (
        <div className="px-2">
          <Notice tone="error" form="line">
            {error}
          </Notice>
        </div>
      )}

      {library.length === 0 ? (
        <EmptyState title="No library items yet" className="py-8">
          Files, screenshots, and pages saved by {bot.name} appear here.
        </EmptyState>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <p className="text-xs text-fg-3">No items match this filter.</p>
          <Button variant="quiet" size="xs" onClick={() => setFilter("all")}>
            Show all
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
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
                  const isBusy = busyId === item.id;
                  const metaParts = [item.size_bytes > 0 ? formatByteSize(item.size_bytes) : null, formatRelative(item.created_at, now)].filter(Boolean);
                  const safeThumb = item.kind === "media" && item.preview_url && isSafeMediaUrl(item.preview_url) ? item.preview_url : null;
                  const leading = safeThumb ? (
                    <img src={safeThumb} alt="" className="size-5 max-w-none shrink-0 rounded-xs object-cover ring-1 ring-line" />
                  ) : (
                    <Glyph icon={KIND_ICON[item.kind]} size={16} />
                  );

                  return (
                    <div key={item.id} data-library-item={item.id}>
                      <ListRow
                        size="md"
                        leading={leading}
                        title={item.title}
                        description={metaParts.join(" · ")}
                        meta={item.pinned ? <Glyph icon={Pin} size={14} className="text-fg-3" /> : undefined}
                        onClick={() => openItem(item)}
                        trailing={
                          <>
                            <IconButton
                              icon={Pin}
                              size="xs"
                              pressed={item.pinned}
                              disabled={isBusy}
                              label={item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
                              onClick={() => void togglePin(item)}
                            />
                            <IconMenu size="xs" label={`More actions for ${item.title}`} items={buildMenuItems(item)} />
                          </>
                        }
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
