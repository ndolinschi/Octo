package scheduler

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MinCronInterval is the shortest permitted interval between consecutive cron runs.
const MinCronInterval = 5 * time.Minute

var (
	ErrInvalidCron        = errors.New("invalid cron expression")
	ErrCronIntervalTooLow = errors.New("cron interval below minimum")
	ErrInvalidTimezone    = errors.New("invalid timezone")
)

// Schedule represents a parsed 5-field cron expression (minute hour dom month dow).
type Schedule struct {
	raw     string
	minute  uint64
	hour    uint32
	dom     uint32
	month   uint16
	dow     uint8
	domWild bool
	dowWild bool
}

var cronAliases = map[string]string{
	"@hourly":   "0 * * * *",
	"@daily":    "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly":   "0 0 * * 0",
	"@monthly":  "0 0 1 * *",
}

// ParseCron parses a 5-field cron expression or standard alias (@hourly, @daily, @weekly).
func ParseCron(expr string) (Schedule, error) {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return Schedule{}, fmt.Errorf("%w: empty expression", ErrInvalidCron)
	}
	normalized := trimmed
	if alias, ok := cronAliases[strings.ToLower(trimmed)]; ok {
		normalized = alias
	}
	fields := strings.Fields(normalized)
	if len(fields) != 5 {
		return Schedule{}, fmt.Errorf("%w: expected 5 fields, got %d", ErrInvalidCron, len(fields))
	}

	minMask, _, err := parseField(fields[0], 0, 59, false)
	if err != nil {
		return Schedule{}, fmt.Errorf("%w: minute: %v", ErrInvalidCron, err)
	}
	hourMask, _, err := parseField(fields[1], 0, 23, false)
	if err != nil {
		return Schedule{}, fmt.Errorf("%w: hour: %v", ErrInvalidCron, err)
	}
	domMask, domWild, err := parseField(fields[2], 1, 31, false)
	if err != nil {
		return Schedule{}, fmt.Errorf("%w: day-of-month: %v", ErrInvalidCron, err)
	}
	monthMask, _, err := parseField(fields[3], 1, 12, false)
	if err != nil {
		return Schedule{}, fmt.Errorf("%w: month: %v", ErrInvalidCron, err)
	}
	dowMask, dowWild, err := parseField(fields[4], 0, 7, true)
	if err != nil {
		return Schedule{}, fmt.Errorf("%w: day-of-week: %v", ErrInvalidCron, err)
	}

	return Schedule{
		raw:     trimmed,
		minute:  minMask,
		hour:    uint32(hourMask),
		dom:     uint32(domMask),
		month:   uint16(monthMask),
		dow:     uint8(dowMask),
		domWild: domWild,
		dowWild: dowWild,
	}, nil
}

func parseField(field string, minVal, maxVal int, wrapSevenToZero bool) (uint64, bool, error) {
	if field == "*" {
		var mask uint64
		for v := minVal; v <= maxVal; v++ {
			mask |= bitFor(v, wrapSevenToZero)
		}
		return mask, true, nil
	}
	var mask uint64
	parts := strings.Split(field, ",")
	for _, part := range parts {
		if part == "" {
			return 0, false, errors.New("empty list item")
		}
		partMask, err := parsePart(part, minVal, maxVal, wrapSevenToZero)
		if err != nil {
			return 0, false, err
		}
		mask |= partMask
	}
	if mask == 0 {
		return 0, false, errors.New("field matches no values")
	}
	return mask, false, nil
}

func parsePart(part string, minVal, maxVal int, wrapSevenToZero bool) (uint64, error) {
	rangeStr := part
	step := 1
	if idx := strings.IndexByte(part, '/'); idx >= 0 {
		rangeStr = part[:idx]
		stepStr := part[idx+1:]
		if strings.ContainsRune(stepStr, '/') {
			return 0, fmt.Errorf("invalid step syntax %q", part)
		}
		parsedStep, err := strconv.Atoi(stepStr)
		if err != nil || parsedStep <= 0 {
			return 0, fmt.Errorf("invalid step %q", stepStr)
		}
		step = parsedStep
	}

	var start, end int
	switch {
	case rangeStr == "*":
		start, end = minVal, maxVal
		if wrapSevenToZero {
			end = 6
		}
	case strings.ContainsRune(rangeStr, '-'):
		bounds := strings.Split(rangeStr, "-")
		if len(bounds) != 2 || bounds[0] == "" || bounds[1] == "" {
			return 0, fmt.Errorf("invalid range %q", rangeStr)
		}
		var err error
		start, err = strconv.Atoi(bounds[0])
		if err != nil {
			return 0, fmt.Errorf("invalid range start %q", bounds[0])
		}
		end, err = strconv.Atoi(bounds[1])
		if err != nil {
			return 0, fmt.Errorf("invalid range end %q", bounds[1])
		}
		if start < minVal || end > maxVal || start > end {
			return 0, fmt.Errorf("range %d-%d out of bounds [%d,%d]", start, end, minVal, maxVal)
		}
	default:
		if strings.ContainsRune(part, '/') {
			return 0, fmt.Errorf("step requires '*' or range in %q", part)
		}
		v, err := strconv.Atoi(rangeStr)
		if err != nil {
			return 0, fmt.Errorf("invalid number %q", rangeStr)
		}
		if v < minVal || v > maxVal {
			return 0, fmt.Errorf("value %d out of bounds [%d,%d]", v, minVal, maxVal)
		}
		start, end = v, v
	}

	var mask uint64
	for v := start; v <= end; v += step {
		mask |= bitFor(v, wrapSevenToZero)
	}
	return mask, nil
}

func bitFor(v int, wrapSevenToZero bool) uint64 {
	if wrapSevenToZero && v == 7 {
		v = 0
	}
	return 1 << uint(v)
}

var locationCache sync.Map // string -> *time.Location

// LoadLocation resolves an IANA timezone name, defaulting empty string to UTC.
func LoadLocation(tz string) (*time.Location, error) {
	trimmed := strings.TrimSpace(tz)
	if trimmed == "" || strings.EqualFold(trimmed, "UTC") {
		return time.UTC, nil
	}
	if cached, ok := locationCache.Load(trimmed); ok {
		return cached.(*time.Location), nil
	}
	loc, err := time.LoadLocation(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %q: %v", ErrInvalidTimezone, trimmed, err)
	}
	locationCache.Store(trimmed, loc)
	return loc, nil
}

// Next computes the earliest fire time strictly after after in loc.
func (s Schedule) Next(after time.Time, loc *time.Location) (time.Time, error) {
	if loc == nil {
		return time.Time{}, fmt.Errorf("%w: nil location", ErrInvalidTimezone)
	}
	if s.minute == 0 || s.hour == 0 || s.dom == 0 || s.month == 0 || s.dow == 0 {
		return time.Time{}, fmt.Errorf("%w: uninitialized schedule", ErrInvalidCron)
	}

	base := after.In(loc)
	// Advance strictly past after onto a whole-minute boundary in monotonic elapsed time.
	rem := time.Duration(base.Second())*time.Second + time.Duration(base.Nanosecond())
	t := base.Add(time.Minute - rem)
	maxYear := base.Year() + 5

	for t.Year() <= maxYear {
		if !s.matchesMonth(t.Month()) {
			next := time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, loc)
			t = ensureAdvance(t, next)
			continue
		}
		if !s.matchesDay(t) {
			next := time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, loc)
			t = ensureAdvance(t, next)
			continue
		}
		if !s.matchesHour(t.Hour()) {
			cand := t.Add(time.Duration(60-t.Minute()) * time.Minute)
			if cand.Minute() == 0 {
				t = cand
			} else {
				t = t.Add(time.Minute)
			}
			continue
		}
		if !s.matchesMinute(t.Minute()) {
			t = t.Add(time.Minute)
			continue
		}
		return t, nil
	}
	return time.Time{}, fmt.Errorf("%w: no matching time within 5 years for %q", ErrInvalidCron, s.raw)
}

func ensureAdvance(cur, cand time.Time) time.Time {
	if cand.After(cur) {
		return cand
	}
	return cur.Add(time.Hour)
}

func (s Schedule) matchesMonth(m time.Month) bool { return s.month&(1<<uint(m)) != 0 }
func (s Schedule) matchesHour(h int) bool         { return s.hour&(1<<uint(h)) != 0 }
func (s Schedule) matchesMinute(m int) bool       { return s.minute&(1<<uint(m)) != 0 }

func (s Schedule) matchesDay(t time.Time) bool {
	domMatch := s.dom&(1<<uint(t.Day())) != 0
	dowMatch := s.dow&(1<<uint(t.Weekday())) != 0
	switch {
	case s.domWild && s.dowWild:
		return true
	case s.domWild:
		return dowMatch
	case s.dowWild:
		return domMatch
	default:
		return domMatch || dowMatch
	}
}

// ValidateMinInterval verifies that expr parses cleanly and never fires more frequently than minInterval.
func ValidateMinInterval(expr string, minInterval time.Duration) error {
	sched, err := ParseCron(expr)
	if err != nil {
		return err
	}
	if minInterval <= 0 {
		return nil
	}

	// Anchor at a leap year so Feb 29 schedules are covered.
	anchor := time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC)
	prev, err := sched.Next(anchor.Add(-time.Minute), time.UTC)
	if err != nil {
		return err
	}
	yearLimit := prev.Year() + 8
	for range 128 {
		next, err := sched.Next(prev, time.UTC)
		if err != nil {
			return err
		}
		gap := next.Sub(prev)
		if gap < minInterval {
			return fmt.Errorf(
				"%w: schedule %q fires every %s, which is shorter than the minimum %s",
				ErrCronIntervalTooLow, strings.TrimSpace(expr), gap, minInterval,
			)
		}
		if next.Year() > yearLimit {
			break
		}
		prev = next
	}
	return nil
}

// HumanSummary produces a concise, human-readable description of a 5-field cron expression.
func HumanSummary(expr string) string {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return ""
	}
	normalized := trimmed
	if alias, ok := cronAliases[strings.ToLower(trimmed)]; ok {
		normalized = alias
	}
	if _, err := ParseCron(normalized); err != nil {
		return trimmed
	}
	fields := strings.Fields(normalized)
	minF, hourF, domF, monthF, dowF := fields[0], fields[1], fields[2], fields[3], fields[4]

	if hourF == "*" && domF == "*" && monthF == "*" && dowF == "*" {
		if minF == "*" {
			return "Every minute"
		}
		if step, ok := strings.CutPrefix(minF, "*/"); ok {
			if n, err := strconv.Atoi(step); err == nil {
				if n == 1 {
					return "Every minute"
				}
				return fmt.Sprintf("Every %d minutes", n)
			}
		}
		if m, err := strconv.Atoi(minF); err == nil {
			if m == 0 {
				return "Every hour"
			}
			return fmt.Sprintf("Every hour at :%02d", m)
		}
	}

	if domF == "*" && monthF == "*" && dowF == "*" {
		if step, ok := strings.CutPrefix(hourF, "*/"); ok {
			if n, err := strconv.Atoi(step); err == nil {
				if m, err := strconv.Atoi(minF); err == nil {
					if m == 0 {
						if n == 1 {
							return "Every hour"
						}
						return fmt.Sprintf("Every %d hours", n)
					}
					return fmt.Sprintf("Every %d hours at :%02d", n, m)
				}
			}
		}
	}

	m, mErr := strconv.Atoi(minF)
	h, hErr := strconv.Atoi(hourF)
	if mErr == nil && hErr == nil && monthF == "*" {
		clock := formatClock(h, m)
		if domF == "*" {
			switch dowF {
			case "*":
				return "Every day at " + clock
			case "1-5":
				return "Weekdays around " + clock
			case "0,6", "6,0", "6-7":
				return "Weekends at " + clock
			default:
				if label, ok := formatDOW(dowF); ok {
					return label + " at " + clock
				}
			}
		} else if dowF == "*" {
			if d, err := strconv.Atoi(domF); err == nil {
				return fmt.Sprintf("Monthly on day %d at %s", d, clock)
			}
		}
	}

	return "Schedule: " + trimmed
}

func formatClock(hour, minute int) string {
	period := "AM"
	displayHour := hour
	switch {
	case hour == 0:
		displayHour = 12
	case hour == 12:
		period = "PM"
	case hour > 12:
		displayHour = hour - 12
		period = "PM"
	}
	return fmt.Sprintf("%d:%02d %s", displayHour, minute, period)
}

var weekdayNames = [...]string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}
var weekdayShort = [...]string{"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}

func formatDOW(field string) (string, bool) {
	if v, err := strconv.Atoi(field); err == nil && v >= 0 && v <= 7 {
		if v == 7 {
			v = 0
		}
		return "Every " + weekdayNames[v], true
	}
	parts := strings.Split(field, ",")
	if len(parts) <= 1 {
		return "", false
	}
	names := make([]string, 0, len(parts))
	for _, p := range parts {
		v, err := strconv.Atoi(p)
		if err != nil || v < 0 || v > 7 {
			return "", false
		}
		if v == 7 {
			v = 0
		}
		names = append(names, weekdayShort[v])
	}
	return strings.Join(names, ", "), true
}
