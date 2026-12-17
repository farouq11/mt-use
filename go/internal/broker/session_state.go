package broker

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// persistedSession is the on-disk resume state for one MT5 account, shared
// byte-for-byte with the Node client (src/session-state.js). A human MT5
// terminal logs in with a password once and then resumes the same session
// from its stored token/cookie/device identity on every restart. mt-use
// used to keep the token and wt_dtoken cookie only in memory, so every
// daemon restart was a fresh password login (and, before the device-ID
// fix, a fresh "device" for prop analytics). The token is a credential:
// the file is private (0600), written atomically, and never logged.
type persistedSession struct {
	Version  int    `json:"version"`
	Server   string `json:"server"`
	Login    uint64 `json:"login"`
	Host     string `json:"host"`
	DeviceID string `json:"device_id"` // hex, 16 bytes
	Token    string `json:"token"`     // hex, 160 bytes
	UM       uint64 `json:"um"`
	Cookie   string `json:"cookie"` // wt_dtoken=...
	SavedAt  string `json:"saved_at"`
}

func safeServerName(server string) string {
	return strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
			return r
		}
		return '-'
	}, server)
}

// runDir anchors the resume state to ONE directory per account. It used
// to be resolved relative to the process working directory ("run/..."),
// so a daemon or CLI started outside the repo root silently created a
// fresh run/ directory, a fresh device ID, and a fresh password login —
// the multi-device pattern prop analytics reject. MT_USE_RUN_DIR (which
// the supervisors export) wins; otherwise the directory is anchored to
// the executable location (bin/ -> repo root), never the CWD.
func runDir() string {
	if dir := os.Getenv("MT_USE_RUN_DIR"); dir != "" {
		return dir
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if filepath.Base(dir) == "bin" {
			dir = filepath.Dir(dir)
		}
		return filepath.Join(dir, "run")
	}
	return "run"
}

func sessionStatePath(login uint64, server string) string {
	if path := os.Getenv("MT5_SESSION_FILE"); path != "" {
		return path
	}
	return filepath.Join(runDir(), fmt.Sprintf(".session-%s-%d.json", safeServerName(server), login))
}

// loadPersistedSession returns nil, nil when no usable resume state exists
// (missing, corrupt, or for a different account). A corrupt file is left in
// place for inspection; the caller falls back to one password login and
// then overwrites it with fresh state.
func loadPersistedSession(login uint64, server string) (*persistedSession, error) {
	path := sessionStatePath(login, server)
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil
	}
	if info.Mode().Perm()&0o077 != 0 {
		// Token material must not stay group/other readable.
		if err := os.Chmod(path, 0o600); err != nil {
			return nil, err
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var state persistedSession
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, nil
	}
	if state.Login != login || state.Server != server {
		return nil, nil
	}
	if _, ok := state.deviceIDBytes(); !ok {
		return nil, nil
	}
	return &state, nil
}

func (s *persistedSession) deviceIDBytes() ([]byte, bool) {
	id, err := hex.DecodeString(s.DeviceID)
	return id, err == nil && len(id) == 16
}

func (s *persistedSession) tokenBytes() ([]byte, bool) {
	token, err := hex.DecodeString(s.Token)
	if err != nil || len(token) != 160 || bytes.Equal(token, make([]byte, 160)) {
		return nil, false
	}
	return token, true
}

func usableToken(token []byte) bool {
	return len(token) == 160 && !bytes.Equal(token, make([]byte, 160))
}

func savePersistedSession(state *persistedSession) error {
	state.Version = 1
	state.SavedAt = time.Now().UTC().Format(time.RFC3339)
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	path := sessionStatePath(state.Login, state.Server)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func deletePersistedSession(login uint64, server string) error {
	err := os.Remove(sessionStatePath(login, server))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
