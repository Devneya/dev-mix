package launcher

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestReleaseEnvironmentRejectsInheritedBootstrapHandoffs(t *testing.T) {
	source := []string{"HOME=/real/home", "USERPROFILE=C:/real/home", "XDG_CONFIG_HOME=/real/config", "SSH_AUTH_SOCK=/real/ssh", "PATH=/normal", "DSH_PERMISSION_MODE=danger-full-access", "DEVNEYA_TUI_HOME=/foreign/preferences"}
	hostile := []string{"DSH_TUI_RESUME_SESSION", "DSH_TUI_RESUME_BACKEND", "DSH_TUI_RESUME_RETRY", "DSH_TUI_BACKEND_HANDOFF", "DSH_TUI_HOST_ENTRY", "DSH_TUI_HOST_ENTRY_PATH", "DSH_TUI_HOST_DELEGATED", "DSH_TUI_RESTART_CHILD", "DSH_TUI_WORKSPACE_TARGET", "DSH_TUI_STANDALONE_CACHE", "DSH_TUI_LAUNCH_PROMPT_SENT", "DSH_TUI_LAUNCHER_PATH", "DSH_TUI_HANDOFF_ACK_FD", "DSH_TUI_SESSION_ROOT", "DSH_TUI_LANG", "DSH_TUI_BACKEND"}
	for _, name := range hostile {
		source = append(source, name+"=/foreign")
	}
	values := map[string]string{}
	for _, entry := range Environment("/owned", "/runtime", Metadata{BuildID: "test"}, source) {
		key, value, _ := strings.Cut(entry, "=")
		values[key] = value
	}
	for _, name := range hostile {
		if name == "DSH_TUI_SESSION_ROOT" || name == "DSH_TUI_LANG" || name == "DSH_TUI_BACKEND" {
			continue
		}
		if _, exists := values[name]; exists {
			t.Fatalf("inherited bootstrap selector %s", name)
		}
	}
	for _, entry := range source[:4] {
		key, want, _ := strings.Cut(entry, "=")
		if values[key] != want {
			t.Fatalf("changed real user environment %s", key)
		}
	}
	if values["DSH_TUI_SESSION_ROOT"] != filepath.Join("/owned", "data", "sessions") || values["DSH_TUI_LANG"] != "en" || values["DSH_TUI_BACKEND"] != "dsh" {
		t.Fatal("unmanaged bootstrap defaults", values)
	}
	for _, name := range []string{"DSH_PERMISSION_MODE", "DEVNEYA_TUI_HOME"} {
		if _, exists := values[name]; exists {
			t.Fatal("inherited", name)
		}
	}
}
