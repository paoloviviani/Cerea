package files

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func searchRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	write(t, root, "src/app.ts", "export const alpha = 1;\nexport const Beta = 2;\n")
	write(t, root, "src/util/helper.ts", "// alpha helper\n")
	write(t, root, "README.md", "alpha docs\r\nsecond line\r\n")
	write(t, root, ".gitignore", "build/\n*.log\nnode_modules\n")
	write(t, root, "build/out.js", "alpha built\n")
	write(t, root, "debug.log", "alpha log\n")
	write(t, root, "node_modules/dep/index.js", "alpha dep\n")
	write(t, root, "id_rsa", "alpha PRIVATE KEY\n")
	write(t, root, "secrets/token.txt", "alpha token\n")
	write(t, root, "blob.bin", "alpha\x00binary")
	write(t, root, "big.txt", "alpha "+strings.Repeat("x", MaxGrepFileBytes))
	if err := os.Symlink("src/app.ts", filepath.Join(root, "link.ts")); err != nil {
		t.Fatal(err)
	}
	git(t, root, "init", "-q")
	git(t, root, "add", "src", "README.md", ".gitignore")
	git(t, root, "commit", "-q", "-m", "init")
	return root
}

func matchPaths(ms []GrepMatch) []string {
	seen := map[string]bool{}
	var out []string
	for _, m := range ms {
		if !seen[m.Path] {
			seen[m.Path] = true
			out = append(out, m.Path)
		}
	}
	return out
}

func TestGrepHonoursGitignoreDenyBinaryAndSize(t *testing.T) {
	root := searchRepo(t)
	s := New([]string{"id_rsa*", "secrets"})
	res, err := s.Grep(context.Background(), root, GrepOptions{Pattern: "alpha"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Engine != "git" || res.Truncated {
		t.Fatalf("engine=%q truncated=%v", res.Engine, res.Truncated)
	}
	got := strings.Join(matchPaths(res.Matches), ",")
	// Only the three real source files: not build/ or *.log (ignored), not
	// node_modules, not the denied key or folder, not the binary, the big
	// file, nor the symlink.
	if got != "README.md,src/app.ts,src/util/helper.ts" {
		t.Fatalf("searched %s", got)
	}
	m := res.Matches[0]
	if m.Path != "README.md" || m.Line != 1 || m.Column != 1 || m.Text != "alpha docs" {
		t.Errorf("first match = %+v (CRLF must be trimmed)", m)
	}
}

func TestGrepOptions(t *testing.T) {
	root := searchRepo(t)
	s := New(nil)
	ctx := context.Background()

	// Case-insensitive by default; the column is the first hit on the line.
	res, _ := s.Grep(ctx, root, GrepOptions{Pattern: "beta"})
	if len(res.Matches) != 1 || res.Matches[0].Line != 2 || res.Matches[0].Column != 14 {
		t.Fatalf("beta = %+v", res.Matches)
	}
	if res, _ = s.Grep(ctx, root, GrepOptions{Pattern: "beta", CaseSensitive: true}); len(res.Matches) != 0 {
		t.Errorf("case-sensitive beta = %+v", res.Matches)
	}
	// A literal pattern is not a regexp.
	if res, _ = s.Grep(ctx, root, GrepOptions{Pattern: "a.pha"}); len(res.Matches) != 0 {
		t.Errorf("literal a.pha = %+v", res.Matches)
	}
	if res, _ = s.Grep(ctx, root, GrepOptions{Pattern: "a.pha", Regex: true}); len(res.Matches) == 0 {
		t.Error("regexp a.pha found nothing")
	}
	// Glob: base name without "/", whole path with it.
	res, _ = s.Grep(ctx, root, GrepOptions{Pattern: "alpha", Glob: "*.md"})
	if p := matchPaths(res.Matches); len(p) != 1 || p[0] != "README.md" {
		t.Errorf("*.md = %v", p)
	}
	res, _ = s.Grep(ctx, root, GrepOptions{Pattern: "alpha", Glob: "src/**/*.ts"})
	if p := matchPaths(res.Matches); len(p) != 2 {
		t.Errorf("src/**/*.ts = %v", p)
	}
	// Bad input.
	for _, o := range []GrepOptions{{Pattern: ""}, {Pattern: "(", Regex: true}, {Pattern: "x", Glob: "["}, {Pattern: strings.Repeat("a", MaxPatternLen+1)}} {
		if _, err := s.Grep(ctx, root, o); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v: err = %v, want invalid", o, err)
		}
	}
}

func TestGrepLimitAndLongLines(t *testing.T) {
	root := t.TempDir()
	var b strings.Builder
	for i := 0; i < 30; i++ {
		b.WriteString("hit " + strings.Repeat("é", 600) + "\n")
	}
	write(t, root, "a.txt", b.String())
	s := New(nil)
	res, err := s.Grep(context.Background(), root, GrepOptions{Pattern: "hit", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Matches) != 10 || !res.Truncated || res.Engine != "walk" {
		t.Fatalf("matches=%d truncated=%v engine=%s", len(res.Matches), res.Truncated, res.Engine)
	}
	if n := len([]rune(res.Matches[0].Text)); n != MaxMatchText {
		t.Errorf("text is %d characters, want %d", n, MaxMatchText)
	}
	// The limit is capped, not trusted.
	res, _ = s.Grep(context.Background(), root, GrepOptions{Pattern: "hit", Limit: 1 << 30})
	if len(res.Matches) != 30 {
		t.Errorf("matches = %d", len(res.Matches))
	}
}

func TestGrepDeadlineReturnsPartialAsTruncated(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 50; i++ {
		write(t, root, filepath.Join("d", string(rune('a'+i%26)), "f"+string(rune('a'+i/26))+".txt"), "needle\n")
	}
	s := New(nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // a deadline already passed
	res, err := s.Grep(ctx, root, GrepOptions{Pattern: "needle"})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Truncated {
		t.Error("an expired deadline must say truncated")
	}
}

func TestWalkFallbackReadsGitignoreNestedAndNegated(t *testing.T) {
	root := t.TempDir() // not a git repo
	write(t, root, ".gitignore", "*.log\n!keep.log\n/top.txt\ndist/\n")
	write(t, root, "a.log", "needle\n")
	write(t, root, "keep.log", "needle\n")
	write(t, root, "top.txt", "needle\n")
	write(t, root, "sub/top.txt", "needle\n")
	write(t, root, "dist/x.js", "needle\n")
	write(t, root, "sub/.gitignore", "private.txt\n")
	write(t, root, "sub/private.txt", "needle\n")
	write(t, root, "sub/public.txt", "needle\n")
	write(t, root, ".git/config", "needle\n")
	s := New(nil)
	res, err := s.Grep(context.Background(), root, GrepOptions{Pattern: "needle"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Engine != "walk" {
		t.Fatalf("engine = %s", res.Engine)
	}
	got := strings.Join(matchPaths(res.Matches), ",")
	if got != "keep.log,sub/public.txt,sub/top.txt" {
		t.Fatalf("searched %s", got)
	}
}

func TestFindFuzzyRanksAndFilters(t *testing.T) {
	root := searchRepo(t)
	s := New([]string{"id_rsa*", "secrets"})
	ctx := context.Background()
	res, err := s.Find(ctx, root, "apts", 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Paths) != 1 || res.Paths[0] != "src/app.ts" {
		t.Fatalf("apts = %v", res.Paths)
	}
	res, _ = s.Find(ctx, root, "helper", 50)
	if len(res.Paths) != 1 || res.Paths[0] != "src/util/helper.ts" {
		t.Fatalf("helper = %v", res.Paths)
	}
	// The file name beats a scattered path match.
	write(t, root, "docs/app/notes.txt", "x")
	s.lists = listCache{} // a new file within the cache window
	res, _ = s.Find(ctx, root, "app", 50)
	if len(res.Paths) < 2 || res.Paths[0] != "src/app.ts" {
		t.Fatalf("app = %v", res.Paths)
	}
	// Never returned: ignored, denied, .git, symlink, binary-agnostic names are fine.
	for _, q := range []string{"out.js", "debug", "id_rsa", "token", "node_modules", ".git", "link"} {
		res, _ = s.Find(ctx, root, q, 50)
		for _, p := range res.Paths {
			if strings.Contains(p, "build/") || strings.HasSuffix(p, ".log") || strings.Contains(p, "node_modules") ||
				p == "id_rsa" || strings.HasPrefix(p, "secrets") || strings.HasPrefix(p, ".git/") || p == "link.ts" {
				t.Errorf("find %q returned %q", q, p)
			}
		}
	}
	if _, err := s.Find(ctx, root, "  ", 50); !errors.Is(err, ErrInvalid) {
		t.Errorf("empty query: %v", err)
	}
}

func TestFindLimitTruncatesAndSkipsDeletedFiles(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 8; i++ {
		write(t, root, "f"+string(rune('a'+i))+".go", "x")
	}
	git(t, root, "init", "-q")
	git(t, root, "add", ".")
	git(t, root, "commit", "-q", "-m", "x")
	if err := os.Remove(filepath.Join(root, "fa.go")); err != nil {
		t.Fatal(err)
	}
	s := New(nil)
	res, _ := s.Find(context.Background(), root, "go", 3)
	if len(res.Paths) != 3 || !res.Truncated {
		t.Fatalf("limit: %v truncated=%v", res.Paths, res.Truncated)
	}
	for _, p := range res.Paths {
		if p == "fa.go" {
			t.Error("a file deleted from disk was returned")
		}
	}
}

func TestSearchNeverFollowsSymlinksOutOfTheWorkspace(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "ws")
	write(t, base, "outside/secret.txt", "needle outside\n")
	write(t, root, "inside.txt", "needle inside\n")
	if err := os.Symlink(filepath.Join(base, "outside"), filepath.Join(root, "out")); err != nil {
		t.Fatal(err)
	}
	s := New(nil)
	res, _ := s.Grep(context.Background(), root, GrepOptions{Pattern: "needle"})
	if p := matchPaths(res.Matches); len(p) != 1 || p[0] != "inside.txt" {
		t.Fatalf("searched %v", p)
	}
	f, _ := s.Find(context.Background(), root, "secret", 10)
	if len(f.Paths) != 0 {
		t.Errorf("find = %v", f.Paths)
	}
}

func TestSearchCacheExpires(t *testing.T) {
	root := t.TempDir()
	write(t, root, "one.txt", "x")
	s := New(nil)
	if r, _ := s.Find(context.Background(), root, "txt", 10); len(r.Paths) != 1 {
		t.Fatal(r.Paths)
	}
	write(t, root, "two.txt", "x")
	c := s.lists.m[root]
	c.at = time.Now().Add(-2 * listCacheTTL)
	s.lists.m[root] = c
	if r, _ := s.Find(context.Background(), root, "txt", 10); len(r.Paths) != 2 {
		t.Fatalf("after expiry: %v", r.Paths)
	}
}
