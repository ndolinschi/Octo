package project

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/prices"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

const defaultUsageDays = 30

// UsageQuery is GET /v1/usage as received: every field is the raw parameter.
type UsageQuery struct {
	From, To  string
	Group     string
	ProjectID string
}

// UsageBucket is one row of the usage report. Contract for subscriptions:
// cost_usd is money spent, so it is 0 (never null) for a bucket that holds only
// flat-rate (subscription) usage and null only when an API request has no known
// cost; subscription_equivalent_usd is what the flat-rate usage would have cost
// per token (null when there is none); flat_rate is true when the bucket holds
// flat-rate usage and nothing else. A bucket with both has flat_rate false and
// both figures.
type UsageBucket struct {
	Key              string   `json:"key"`
	Label            string   `json:"label"`
	InputTokens      int64    `json:"input_tokens"`
	OutputTokens     int64    `json:"output_tokens"`
	CacheReadTokens  int64    `json:"cache_read_tokens"`
	CacheWriteTokens int64    `json:"cache_write_tokens"`
	Requests         int64    `json:"requests"`
	CostUSD          *float64 `json:"cost_usd"`
	CostEstimated    bool     `json:"cost_estimated"`
	// SubscriptionEquivalentUSD is what flat-rate (subscription) agents'
	// usage would have cost per token by their own figures: not spent, not in
	// CostUSD (null when there is none).
	SubscriptionEquivalentUSD *float64 `json:"subscription_equivalent_usd"`
	FlatRate                  bool     `json:"flat_rate"`
	// TokensEstimated: some token counts in the bucket are the harness's estimate (an ACP agent reported none).
	TokensEstimated bool `json:"tokens_estimated"`
}

type UsageReport struct {
	From    string        `json:"from"`
	To      string        `json:"to"`
	Group   string        `json:"group"`
	Buckets []UsageBucket `json:"buckets"`
	Total   UsageBucket   `json:"total"`
}

// Usage aggregates usage rows across all projects, or one when q.ProjectID is set.
func (s *Service) Usage(ctx context.Context, q UsageQuery) (UsageReport, error) {
	group, from, to, err := s.usageRange(q)
	if err != nil {
		return UsageReport{}, err
	}
	dbs, err := s.usageDBs(ctx, q.ProjectID)
	if err != nil {
		return UsageReport{}, err
	}
	fromS, toS := projectstore.Stamp(from), projectstore.Stamp(to)
	acc := map[string]*UsageBucket{}
	cost := map[string]*costSum{}
	var keys []string
	for _, db := range dbs {
		rows, err := db.UsageRows(ctx, fromS, toS, group)
		if err != nil {
			if q.ProjectID == "" && ctx.Err() == nil {
				_ = s.store.Classify(db.ID(), err)
				slog.Warn("usage: skipping unreadable project database", "project", db.ID(), "err", err)
				continue
			}
			return UsageReport{}, storeErr(s.store.Classify(db.ID(), err))
		}
		for _, r := range rows {
			b, ok := acc[r.Key]
			if !ok {
				b, cost[r.Key] = &UsageBucket{Key: r.Key, Label: r.Label}, &costSum{}
				acc[r.Key] = b
				keys = append(keys, r.Key)
			}
			addRow(b, cost[r.Key], r, s.prices)
		}
	}
	rep := UsageReport{
		From: from.Format(time.RFC3339), To: to.Format(time.RFC3339), Group: string(group),
		Buckets: make([]UsageBucket, 0, len(keys)),
		Total:   UsageBucket{Key: "total", Label: "Total"},
	}
	var totalCost costSum
	for _, k := range keys {
		b := acc[k]
		cost[k].apply(b)
		totalCost.merge(*cost[k])
		rep.Buckets = append(rep.Buckets, *b)
		sumTokens(&rep.Total, *b)
	}
	totalCost.apply(&rep.Total)
	sortBuckets(rep.Buckets, group)
	return rep, nil
}

func (s *Service) usageRange(q UsageQuery) (projectstore.UsageGroup, time.Time, time.Time, error) {
	group := projectstore.UsageGroup(q.Group)
	if q.Group == "" {
		group = projectstore.GroupDay
	}
	if !group.Valid() {
		return "", time.Time{}, time.Time{}, invalid("group must be day, model, project or agent")
	}
	var from, to time.Time
	var err error
	if q.To != "" {
		if to, err = parseUsageTime("to", q.To); err != nil {
			return "", from, to, err
		}
	} else {
		tomorrow := s.now().UTC().AddDate(0, 0, 1)
		to = time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 0, 0, 0, 0, time.UTC)
	}
	if q.From != "" {
		if from, err = parseUsageTime("from", q.From); err != nil {
			return "", from, to, err
		}
	} else {
		from = to.AddDate(0, 0, -defaultUsageDays)
	}
	if from.After(to) {
		return "", from, to, invalid("from must not be after to")
	}
	return group, from, to, nil
}

// parseUsageTime accepts RFC 3339 or a UTC day (YYYY-MM-DD).
func parseUsageTime(name, v string) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339, v); err == nil {
		return t.UTC(), nil
	}
	if t, err := time.Parse(time.DateOnly, v); err == nil {
		return t, nil
	}
	return time.Time{}, invalid("%s must be RFC 3339 or YYYY-MM-DD", name)
}

func (s *Service) usageDBs(ctx context.Context, pid string) ([]*projectstore.DB, error) {
	if pid != "" {
		db, err := s.db(ctx, pid)
		if err != nil {
			return nil, err
		}
		return []*projectstore.DB{db}, nil
	}
	ids, err := s.store.IDs(ctx)
	if err != nil {
		return nil, err
	}
	dbs := make([]*projectstore.DB, 0, len(ids))
	for _, id := range ids {
		db, err := s.db(ctx, id)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			slog.Warn("usage: skipping unavailable project database", "project", id, "err", err)
			continue
		}
		dbs = append(dbs, db)
	}
	return dbs, nil
}

// costSum tracks a bucket's cost: source-reported parts are summed as they
// are; API rows without one are estimated from the price table when the model
// has a price. A bucket with neither has no cost (nil, never zero).
type costSum struct {
	usd       float64
	any       bool
	estimated bool
	sub       float64
	subAny    bool
	// flat counts flat-rate rows, paid the other rows (flat-rate rows excluded).
	flat, paid int
}

func (c *costSum) merge(o costSum) {
	c.usd += o.usd
	c.any = c.any || o.any
	c.estimated = c.estimated || o.estimated
	c.sub += o.sub
	c.subAny = c.subAny || o.subAny
	c.flat += o.flat
	c.paid += o.paid
}

func (c costSum) apply(b *UsageBucket) {
	if c.any {
		v := c.usd
		b.CostUSD = &v
	}
	b.CostEstimated = c.estimated
	if c.flat > 0 && c.paid == 0 {
		b.FlatRate = true
		if b.CostUSD == nil {
			zero := 0.0
			b.CostUSD = &zero // nothing was spent: 0, not unknown
		}
	}
	if c.subAny {
		v := c.sub
		b.SubscriptionEquivalentUSD = &v
	}
}

func addRow(b *UsageBucket, c *costSum, r projectstore.UsageRow, tab prices.Table) {
	b.InputTokens += r.InputTokens
	b.OutputTokens += r.OutputTokens
	b.CacheReadTokens += r.CacheReadTokens
	b.CacheWriteTokens += r.CacheWriteTokens
	b.Requests += r.Requests
	b.TokensEstimated = b.TokensEstimated || r.TokensEstimated
	if r.Flat {
		c.flat++
	} else {
		c.paid++
	}
	switch {
	case r.Flat:
		if r.Reported {
			c.sub += r.ReportedCostUSD
			c.subAny = true
		}
	case r.Reported:
		c.usd += r.ReportedCostUSD
		c.any = true
		c.estimated = c.estimated || r.ReportedEstimated
	case r.Source == projectstore.SourceAPI:
		est, ok := tab.Estimate(r.Model, prices.Tokens{
			Input: r.InputTokens, Output: r.OutputTokens, CacheRead: r.CacheReadTokens, CacheWrite: r.CacheWriteTokens,
		})
		if ok {
			c.usd += est
			c.any, c.estimated = true, true
		}
	}
}

func sumTokens(t *UsageBucket, b UsageBucket) {
	t.InputTokens += b.InputTokens
	t.OutputTokens += b.OutputTokens
	t.CacheReadTokens += b.CacheReadTokens
	t.CacheWriteTokens += b.CacheWriteTokens
	t.Requests += b.Requests
	t.TokensEstimated = t.TokensEstimated || b.TokensEstimated
}

// sortBuckets orders days oldest first and the other groups by tokens, largest first.
func sortBuckets(bs []UsageBucket, g projectstore.UsageGroup) {
	slices.SortFunc(bs, func(a, b UsageBucket) int {
		if g == projectstore.GroupDay {
			return strings.Compare(a.Key, b.Key)
		}
		return cmp.Or(cmp.Compare(b.InputTokens+b.OutputTokens, a.InputTokens+a.OutputTokens), strings.Compare(a.Key, b.Key))
	})
}
