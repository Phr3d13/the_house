package server

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// fixBlobs walks the provided dir and replaces (":") to ("-") in the file
// prefix. (e.g. sha256:1234 -> sha256-1234)
func fixBlobs(dir string) error {
	started := time.Now()
	var visited, renamed uint64
	lastProgress := started
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return fmt.Errorf("visit %q: %w", path, err)
		}
		visited++
		baseName := filepath.Base(path)
		typ, sha, ok := strings.Cut(baseName, ":")
		if ok && typ == "sha256" {
			newPath := filepath.Join(filepath.Dir(path), typ+"-"+sha)
			if err := os.Rename(path, newPath); err != nil {
				return fmt.Errorf("rename %q to %q: %w", path, newPath, err)
			}
			renamed++
		}
		now := time.Now()
		if visited%10000 == 0 || now.Sub(lastProgress) >= 10*time.Second {
			slog.Info("startup stage progress", "stage", "fix_blobs", "visited", visited, "renamed", renamed, "elapsed", now.Sub(started).String(), "current_path", path)
			lastProgress = now
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("walk blob directory %q after visiting %d entries and renaming %d blobs: %w", dir, visited, renamed, err)
	}
	slog.Info("startup stage summary", "stage", "fix_blobs", "visited", visited, "renamed", renamed, "elapsed", time.Since(started).String())
	return nil
}
