package broker

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// loadOrCreateDeviceID returns a stable 16-byte device identifier for one
// account. The MT5 login payload carries a device ID; generating a fresh
// random one on every daemon start made prop analytics count each restart
// as a new "device" (FeneFX reached 11 devices). Persisting it per
// server+login keeps reconnects on the same device identity. The file is
// private (0600) and lives beside the credential files under run/ unless
// MT5_DEVICE_ID_FILE overrides the path.
func loadOrCreateDeviceID(login uint64, server string) ([]byte, error) {
	path := deviceIDPath(login, server)
	if raw, err := os.ReadFile(path); err == nil {
		id, derr := hex.DecodeString(strings.TrimSpace(string(raw)))
		if derr == nil && len(id) == 16 {
			return id, nil
		}
		// Corrupt/short file: fall through and replace it once.
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return nil, err
	}
	if err := writeDeviceID(path, id); err != nil {
		return nil, err
	}
	return id, nil
}

func deviceIDPath(login uint64, server string) string {
	if path := os.Getenv("MT5_DEVICE_ID_FILE"); path != "" {
		return path
	}
	return filepath.Join(runDir(), fmt.Sprintf(".device-id-%s-%d", safeServerName(server), login))
}

func writeDeviceID(path string, id []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, []byte(hex.EncodeToString(id)+"\n"), 0o600); err != nil {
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

// ensureDeviceIDFile keeps the standalone device-ID file in sync with the
// identity stored in the persisted session, so the Go daemon and the Node
// client always present the same device for one account.
func ensureDeviceIDFile(login uint64, server string, id []byte) error {
	path := deviceIDPath(login, server)
	if raw, err := os.ReadFile(path); err == nil {
		existing, derr := hex.DecodeString(strings.TrimSpace(string(raw)))
		if derr == nil && len(existing) == 16 && string(existing) == string(id) {
			return nil
		}
	}
	return writeDeviceID(path, id)
}
