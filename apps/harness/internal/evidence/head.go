package evidence

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type headFile struct {
	Hash    string `json:"hash"`
	Seq     uint64 `json:"seq"`
	Records uint64 `json:"records"`
}

func (l *Log) headPath() string {
	return filepath.Join(filepath.Dir(l.path), "evidence.head")
}

func (l *Log) loadHead() (headFile, error) {
	b, err := os.ReadFile(l.headPath())
	if err != nil {
		if os.IsNotExist(err) {
			return headFile{}, nil
		}
		return headFile{}, err
	}
	var h headFile
	if err := json.Unmarshal(b, &h); err != nil {
		return headFile{}, err
	}
	return h, nil
}

func (l *Log) writeHeadLocked(hash string, seq uint64) error {
	h := headFile{Hash: hash, Seq: seq, Records: seq}
	b, err := json.Marshal(h)
	if err != nil {
		return err
	}
	tmp := l.headPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, l.headPath())
}
