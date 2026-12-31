package diag

// scrubHoldBack is how many trailing bytes StreamScrub keeps so a secret split
// across chunks is still matched by Scrub.
const scrubHoldBack = 256

// StreamScrub redacts credential-like text from a byte stream chunk by chunk.
type StreamScrub struct {
	hold string
}

// Write returns the portion of chunk that is safe to publish now.
func (s *StreamScrub) Write(chunk []byte) []byte {
	if len(chunk) == 0 {
		return nil
	}
	text := Scrub(s.hold + string(chunk))
	keep := scrubHoldBack
	if len(text) <= keep {
		s.hold = text
		return nil
	}
	cut := len(text) - keep
	for cut > 0 && cut < len(text) && text[cut]&0xC0 == 0x80 {
		cut--
	}
	s.hold = text[cut:]
	return []byte(text[:cut])
}

// Flush publishes what was still held back.
func (s *StreamScrub) Flush() []byte {
	if s.hold == "" {
		return nil
	}
	out := []byte(Scrub(s.hold))
	s.hold = ""
	return out
}
