package bots

// Service methods: library items and the URL checks they need.

import (
	"context"
	"fmt"
	"os"
	"strings"
)

// ListLibrary returns Library items for botID matching filter.
func (s *Service) ListLibrary(ctx context.Context, botID string, filter LibraryFilter) ([]BotLibraryItem, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListLibraryItems(ctx, botID, filter)
}

func isHTTPURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || hasControlChar(s) {
		return false
	}
	lower := strings.ToLower(s)
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
}

func isSafeRasterDataURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || hasControlChar(s) {
		return false
	}
	lower := strings.ToLower(s)
	for _, prefix := range []string{
		"data:image/png;",
		"data:image/jpeg;",
		"data:image/jpg;",
		"data:image/webp;",
		"data:image/gif;",
		"data:image/avif;",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 32 || r == 127 {
			return true
		}
	}
	return false
}

// hasURIScheme reports whether s starts with a URI scheme (e.g. "javascript:", "data:", "file:")
// or a protocol-relative prefix ("//"), which must never fall through to workspace ResolvePath.
func hasURIScheme(s string) bool {
	if strings.HasPrefix(s, "//") {
		return true
	}
	colon := strings.IndexByte(s, ':')
	if colon <= 0 {
		return false
	}
	for i := 0; i < colon; i++ {
		c := s[i]
		if i == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
				return false
			}
		} else if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

// CreateLibraryItem registers a file, media asset, page, or link in a bot's Library.
func (s *Service) CreateLibraryItem(ctx context.Context, botID string, in CreateLibraryItemInput) (BotLibraryItem, error) {
	target := strings.TrimSpace(in.PathOrURL)
	if target == "" || hasControlChar(target) {
		return BotLibraryItem{}, fmt.Errorf("%w: path_or_url is required", ErrInvalid)
	}
	if in.Kind == LibraryLink {
		if !isHTTPURL(target) {
			return BotLibraryItem{}, fmt.Errorf("%w: link path_or_url must be an http(s) URL", ErrInvalid)
		}
	} else if !isHTTPURL(target) {
		if hasURIScheme(target) {
			return BotLibraryItem{}, fmt.Errorf("%w: invalid library path scheme", ErrInvalid)
		}
		abs, err := s.computer.ResolvePath(target)
		if err != nil {
			return BotLibraryItem{}, fmt.Errorf("%w: invalid library path: %v", ErrInvalid, err)
		}
		if in.SizeBytes == 0 {
			if info, serr := os.Stat(abs); serr == nil && !info.IsDir() {
				in.SizeBytes = info.Size()
			}
		}
	}
	if preview := strings.TrimSpace(in.PreviewURL); preview != "" {
		if hasControlChar(preview) {
			return BotLibraryItem{}, fmt.Errorf("%w: preview_url contains invalid characters", ErrInvalid)
		}
		if len(preview) > 128*1024 {
			return BotLibraryItem{}, fmt.Errorf("%w: preview_url exceeds 128 KiB limit", ErrInvalid)
		}
		if !isHTTPURL(preview) && !isSafeRasterDataURL(preview) {
			if hasURIScheme(preview) {
				return BotLibraryItem{}, fmt.Errorf("%w: preview_url must be http(s), a raster image data URL, or a workspace-relative path", ErrInvalid)
			}
			if _, err := s.computer.ResolvePath(preview); err != nil {
				return BotLibraryItem{}, fmt.Errorf("%w: preview_url must be http(s), a raster image data URL, or a workspace-relative path", ErrInvalid)
			}
		}
	}
	if len(in.PreviewText) > 4096 {
		in.PreviewText = in.PreviewText[:4096]
	}
	item, err := s.store.CreateLibraryItem(ctx, botID, in)
	if err != nil {
		return BotLibraryItem{}, err
	}
	s.events.PublishLibraryUpdated(item)
	s.publishBotRefresh(ctx, botID)
	return item, nil
}

// UpdateLibraryItem updates title/pinned on a Library item owned by botID.
func (s *Service) UpdateLibraryItem(ctx context.Context, botID, itemID string, in UpdateLibraryItemInput) (BotLibraryItem, error) {
	cur, err := s.store.GetLibraryItem(ctx, itemID)
	if err != nil {
		return BotLibraryItem{}, err
	}
	if cur.BotID != botID {
		return BotLibraryItem{}, ErrNotFound
	}
	updated, err := s.store.UpdateLibraryItem(ctx, itemID, in)
	if err != nil {
		return BotLibraryItem{}, err
	}
	s.events.PublishLibraryUpdated(updated)
	return updated, nil
}

// DeleteLibraryItem removes a Library item owned by botID.
func (s *Service) DeleteLibraryItem(ctx context.Context, botID, itemID string) error {
	cur, err := s.store.GetLibraryItem(ctx, itemID)
	if err != nil {
		return err
	}
	if cur.BotID != botID {
		return ErrNotFound
	}
	if err := s.store.DeleteLibraryItem(ctx, itemID); err != nil {
		return err
	}
	s.events.PublishLibraryDeleted(botID, itemID)
	s.publishBotRefresh(ctx, botID)
	return nil
}
