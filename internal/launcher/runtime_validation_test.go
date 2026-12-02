package launcher

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRuntimeValidationWaitsForEveryDigest(t *testing.T) {
	dir := t.TempDir()
	body := []byte(strings.Repeat("runtime validation fixture\n", 1024))
	m := Metadata{Files: map[string]File{}}
	for i := 0; i < 96; i++ {
		name := fmt.Sprintf("%03d.txt", i)
		if err := os.WriteFile(filepath.Join(dir, name), body, 0644); err != nil {
			t.Fatal(err)
		}
		m.Files[name] = File{Size: int64(len(body)), SHA256: digest(body), Mode: 0644}
	}
	if err := validateTree(dir, m, false); err != nil {
		t.Fatal(err)
	}
	// A same-size change in the final queued file must be observed before
	// validation returns; path enumeration alone cannot establish integrity.
	changed := append([]byte(nil), body...)
	changed[len(changed)-1] ^= 1
	last := filepath.Join(dir, "095.txt")
	if err := os.WriteFile(last, changed, 0644); err != nil {
		t.Fatal(err)
	}
	if err := validateTree(dir, m, false); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("late corrupted file accepted: %v", err)
	}
	if err := os.WriteFile(last, body, 0644); err != nil {
		t.Fatal(err)
	}
	// A traversal failure must also stop and join outstanding digest workers.
	if err := os.Mkdir(filepath.Join(dir, "unexpected"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := validateTree(dir, m, false); err == nil {
		t.Fatal("unexpected directory accepted")
	}
	if err := os.Remove(filepath.Join(dir, "unexpected")); err != nil {
		t.Fatal(err)
	}
	if err := validateTree(dir, m, false); err != nil {
		t.Fatal(err)
	}
}
