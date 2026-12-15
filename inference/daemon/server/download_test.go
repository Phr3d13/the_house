package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ollama/ollama/api"
	"github.com/ollama/ollama/transfer"
	"github.com/ollama/ollama/types/model"
)

func TestDownloadChunkRedirects(t *testing.T) {
	for _, tc := range []struct {
		name     string
		location string
		insecure bool
		wantErr  string
		wantHits int32
	}{
		{name: "public", location: "https://8.8.8.8/data", wantHits: 2},
		{name: "private", location: "https://127.0.0.1/data", wantErr: "not allowed", wantHits: 1},
		{name: "downgrade", location: "http://8.8.8.8/data", wantErr: "not allowed", wantHits: 1},
		{name: "lookup", wantErr: "not allowed"},
		{name: "insecure", insecure: true, wantHits: 2},
		{name: "loop", location: "https://8.8.4.4/start", wantErr: "stopped after 10 redirects", wantHits: 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			var location string
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				if r.URL.Path == "/start" {
					http.Redirect(w, r, location, http.StatusTemporaryRedirect)
					return
				}
				w.Header().Set("Content-Length", "1")
				w.Header().Set("Content-Range", "bytes 0-0/1")
				w.WriteHeader(http.StatusPartialContent)
				w.Write([]byte("x"))
			}))
			t.Cleanup(server.Close)
			location = tc.location
			if location == "" {
				location = server.URL + "/data"
			}
			client := transfer.NewRedirectClient("https://registry.example", tc.insecure)
			t.Cleanup(client.CloseIdleConnections)
			tr := server.Client().Transport.(*http.Transport).Clone()
			client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if err := transfer.ValidateRedirectTarget(req.Context(), req.URL, "https://registry.example", tc.insecure); err != nil {
					return nil, err
				}
				return tr.RoundTrip(req)
			})
			tr.TLSClientConfig.ServerName = "127.0.0.1"
			dial := tr.DialContext
			tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
				// Route only the public fixture addresses to the test server.
				if addr == "8.8.4.4:443" || addr == "8.8.8.8:443" || addr == "8.8.8.8:80" {
					return new(net.Dialer).DialContext(ctx, network, server.Listener.Addr().String())
				}
				return dial(ctx, network, addr)
			}
			requestURL, _ := url.Parse("https://8.8.4.4/start")
			if tc.name == "lookup" {
				requestURL, _ = url.Parse(strings.Replace(server.URL, "127.0.0.1", "localhost", 1) + "/data")
			}
			download := &blobDownload{Name: filepath.Join(t.TempDir(), "blob")}
			part := &blobDownloadPart{Size: 1, blobDownload: download}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			var body bytes.Buffer
			err := download.downloadChunk(ctx, client, requestURL, &body, part)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("downloadChunk() error = %v, want %q", err, tc.wantErr)
				}
			} else if err != nil || body.String() != "x" {
				t.Fatalf("downloadChunk() = %q, %v, want x, nil", body.String(), err)
			}
			if got := hits.Load(); got != tc.wantHits {
				t.Errorf("requests = %d, want %d", got, tc.wantHits)
			}
		})
	}
}

func TestDownloadDiscoveryRedirectOrigin(t *testing.T) {
	t.Run("same origin", func(t *testing.T) {
		var hits atomic.Int32
		registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if r.URL.Path == "/start" {
				http.Redirect(w, r, "/data", http.StatusTemporaryRedirect)
				return
			}
			fmt.Fprint(w, "ok")
		}))
		defer registry.Close()
		base, _ := url.Parse(registry.URL)
		client := &http.Client{CheckRedirect: downloadDiscoveryRedirect(base)}
		resp, err := client.Get(registry.URL + "/start")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || hits.Load() != 2 {
			t.Fatalf("same-origin redirect: status %d, hits %d", resp.StatusCode, hits.Load())
		}
	})

	t.Run("different port", func(t *testing.T) {
		var targetHits atomic.Int32
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			targetHits.Add(1)
		}))
		defer target.Close()
		registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+"/private", http.StatusFound)
		}))
		defer registry.Close()
		base, _ := url.Parse(registry.URL)
		client := &http.Client{CheckRedirect: downloadDiscoveryRedirect(base)}
		resp, err := client.Get(registry.URL + "/start")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusFound || targetHits.Load() != 0 {
			t.Fatalf("different-port redirect: status %d, target hits %d", resp.StatusCode, targetHits.Load())
		}
	})

	t.Run("https downgrade", func(t *testing.T) {
		var registryURL string
		registry := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			loc := strings.Replace(registryURL, "https://", "http://", 1) + "/data"
			http.Redirect(w, r, loc, http.StatusTemporaryRedirect)
		}))
		defer registry.Close()
		registryURL = registry.URL
		base, _ := url.Parse(registry.URL)
		client := registry.Client()
		client.CheckRedirect = downloadDiscoveryRedirect(base)
		resp, err := client.Get(registry.URL + "/start")
		if err == nil {
			resp.Body.Close()
		}
		if err == nil || !strings.Contains(err.Error(), "not allowed") {
			t.Fatalf("HTTPS downgrade was followed: %v", err)
		}
	})
}

func TestDownloadRedirect(t *testing.T) {
	var hits atomic.Int32
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Length", "1")
		w.Header().Set("Content-Range", "bytes 0-0/1")
		w.WriteHeader(http.StatusPartialContent)
		w.Write([]byte("x"))
	}))
	t.Cleanup(cdn.Close)
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, cdn.URL, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(registry.Close)
	requestURL, _ := url.Parse(strings.Replace(registry.URL, "127.0.0.1", "localhost", 1))
	for _, insecure := range []bool{false, true} {
		download := &blobDownload{
			Name: filepath.Join(t.TempDir(), "blob"), Total: 1,
			Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte("x"))),
		}
		if err := download.newPart(0, 1); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		err := download.run(ctx, requestURL, &registryOptions{Insecure: insecure})
		cancel()
		if insecure {
			if err != nil || hits.Load() != 1 {
				t.Fatalf("insecure download: error = %v, requests = %d, want nil, 1", err, hits.Load())
			}
		} else if err == nil || !strings.Contains(err.Error(), "not allowed") || hits.Load() != 0 {
			t.Fatalf("download: error = %v, requests = %d, want rejection before request", err, hits.Load())
		}
	}
}

func BenchmarkDownloadChunkCompletion(b *testing.B) {
	data := make([]byte, 1024*1024)
	digest := fmt.Sprintf("sha256:%x", sha256.Sum256(data))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprint(len(data)))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", len(data)-1, len(data)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data)
	}))
	b.Cleanup(server.Close)

	requestURL, err := url.Parse(server.URL)
	if err != nil {
		b.Fatal(err)
	}
	downloadPath := filepath.Join(b.TempDir(), "blob")

	b.SetBytes(int64(len(data)))
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		download := &blobDownload{Name: downloadPath, Digest: digest}
		part := &blobDownloadPart{Size: int64(len(data)), blobDownload: download}
		if err := download.downloadChunk(b.Context(), server.Client(), requestURL, io.Discard, part); err != nil {
			b.Fatal(err)
		}
	}
}


func TestDownloadChunkRejectsInvalidRangeResponses(t *testing.T) {
	for _, tc := range []struct {
		name         string
		status       int
		contentRange string
	}{
		{name: "range ignored", status: http.StatusOK},
		{name: "wrong start", status: http.StatusPartialContent, contentRange: "bytes 0-1/6"},
		{name: "wrong total", status: http.StatusPartialContent, contentRange: "bytes 2-3/7"},
		{name: "unknown total", status: http.StatusPartialContent, contentRange: "bytes 2-3/*"},
		{name: "malformed range", status: http.StatusPartialContent, contentRange: "not-a-range"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if got := r.Header.Get("Range"); got != "bytes=2-3" {
					t.Errorf("Range header = %q, want bytes=2-3", got)
				}
				if tc.contentRange != "" {
					w.Header().Set("Content-Range", tc.contentRange)
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte("ab"))
			}))
			defer server.Close()

			requestURL, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			download := &blobDownload{
				Name: filepath.Join(t.TempDir(), "blob"),
				Total: 6,
				Digest: "sha256:" + strings.Repeat("0", 64),
			}
			part := &blobDownloadPart{blobDownload: download, Offset: 2, Size: 2}
			var body bytes.Buffer
			err = download.downloadChunk(t.Context(), server.Client(), requestURL, &body, part)
			if err == nil {
				t.Fatal("downloadChunk() succeeded with an invalid range response")
			}
			if !errors.Is(err, errInvalidRangeResponse) {
				t.Fatalf("downloadChunk() error = %v, want errInvalidRangeResponse", err)
			}
			if body.Len() != 0 || part.Completed.Load() != 0 {
				t.Fatalf("invalid response wrote bytes: body=%q completed=%d", body.String(), part.Completed.Load())
			}
		})
	}
}

func TestDownloadChunkAcceptsExactWholeBlobWithoutRangeSupport(t *testing.T) {
	payload := []byte("complete")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprint(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer server.Close()

	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	download := &blobDownload{Total: int64(len(payload))}
	part := &blobDownloadPart{blobDownload: download, Size: int64(len(payload))}
	var body bytes.Buffer
	if err := download.downloadChunk(t.Context(), server.Client(), requestURL, &body, part); err != nil {
		t.Fatalf("downloadChunk() error = %v, want nil for exact full-blob response", err)
	}
	if body.String() != string(payload) || part.Completed.Load() != int64(len(payload)) {
		t.Fatalf("downloadChunk() wrote %q and recorded %d bytes, want %q and %d",
			body.String(), part.Completed.Load(), payload, len(payload))
	}
}

func TestDownloadChunkAcceptsChunkedWholeBlobWithoutRangeSupport(t *testing.T) {
	payload := []byte("complete")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer server.Close()

	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	download := &blobDownload{Total: int64(len(payload))}
	part := &blobDownloadPart{blobDownload: download, Size: int64(len(payload))}
	var body bytes.Buffer
	if err := download.downloadChunk(t.Context(), server.Client(), requestURL, &body, part); err != nil {
		t.Fatalf("downloadChunk() error = %v, want nil for a complete chunked response", err)
	}
	if body.String() != string(payload) {
		t.Fatalf("downloadChunk() wrote %q, want %q", body.String(), payload)
	}
}

func TestPrepareResumesOnlyACompleteValidPartialPartition(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Errorf("request method = %s, want HEAD", r.Method)
		}
		w.Header().Set("Content-Length", "6")
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("valid partial chunks are retained", func(t *testing.T) {
		blobPath := filepath.Join(t.TempDir(), "blob")
		download := &blobDownload{Name: blobPath, Digest: "sha256:" + strings.Repeat("a", 64)}
		if err := os.WriteFile(blobPath+"-partial", []byte("abcdef"), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, spec := range []struct {
			n, offset, size, completed int64
		}{
			{n: 0, offset: 0, size: 3, completed: 3},
			{n: 1, offset: 3, size: 3, completed: 1},
		} {
			part := &blobDownloadPart{
				N: int(spec.n), Offset: spec.offset, Size: spec.size, blobDownload: download,
			}
			part.Completed.Store(spec.completed)
			if err := download.writePart(part.Name(), part); err != nil {
				t.Fatal(err)
			}
		}

		if err := download.Prepare(t.Context(), requestURL, &registryOptions{Insecure: true}); err != nil {
			t.Fatal(err)
		}
		if download.Total != 6 || len(download.Parts) != 2 || download.Completed.Load() != 4 {
			t.Fatalf("restored state: total=%d parts=%d completed=%d, want 6/2/4",
				download.Total, len(download.Parts), download.Completed.Load())
		}
	})

	t.Run("missing chunk metadata restarts cleanly", func(t *testing.T) {
		blobPath := filepath.Join(t.TempDir(), "blob")
		download := &blobDownload{Name: blobPath, Digest: "sha256:" + strings.Repeat("b", 64)}
		if err := os.WriteFile(blobPath+"-partial", []byte("abcdef"), 0o600); err != nil {
			t.Fatal(err)
		}
		part := &blobDownloadPart{N: 0, Offset: 0, Size: 3, blobDownload: download}
		part.Completed.Store(3)
		if err := download.writePart(part.Name(), part); err != nil {
			t.Fatal(err)
		}

		if err := download.Prepare(t.Context(), requestURL, &registryOptions{Insecure: true}); err != nil {
			t.Fatal(err)
		}
		if download.Total != 6 || len(download.Parts) != 1 ||
			download.Parts[0].Offset != 0 || download.Parts[0].Size != 6 ||
			download.Completed.Load() != 0 {
			t.Fatalf("inconsistent state was not reset: total=%d parts=%+v completed=%d",
				download.Total, download.Parts, download.Completed.Load())
		}
		if _, err := os.Stat(blobPath + "-partial"); !os.IsNotExist(err) {
			t.Fatalf("stale partial blob still exists after reset: %v", err)
		}
	})
}

func TestPrepareRejectsUnknownBlobSizeInsteadOfCreatingAnEmptyBlob(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	download := &blobDownload{Name: filepath.Join(t.TempDir(), "blob"), Digest: "sha256:" + strings.Repeat("c", 64)}
	err = download.Prepare(t.Context(), requestURL, &registryOptions{Insecure: true})
	if err == nil || !strings.Contains(err.Error(), "invalid Content-Length") {
		t.Fatalf("Prepare() error = %v, want an invalid Content-Length error", err)
	}
	if len(download.Parts) != 0 {
		t.Fatalf("Prepare() created %d parts without a known blob size", len(download.Parts))
	}
}

func TestBlobDownloadFinishUnblocksWaitersOnPrepareFailure(t *testing.T) {
	download := &blobDownload{
		Digest: "sha256:" + strings.Repeat("0", 64),
		Total:  1,
		done:   make(chan struct{}),
	}
	waiterResult := make(chan error, 1)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()

	go func() {
		waiterResult <- download.Wait(ctx, func(api.ProgressResponse) {})
	}()
	select {
	case <-time.After(20 * time.Millisecond):
	case <-ctx.Done():
		t.Fatal("waiter context expired before preparation failure was reported")
	}

	prepareErr := errors.New("could not read partial download metadata")
	download.finish(prepareErr)
	select {
	case err := <-waiterResult:
		if !errors.Is(err, prepareErr) {
			t.Fatalf("Wait() error = %v, want %v", err, prepareErr)
		}
	case <-time.After(time.Second):
		t.Fatal("shared blob waiter remained blocked after preparation failed")
	}
}

func TestWaitForDownloadRetryStopsOnCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	started := time.Now()
	err := waitForDownloadRetry(ctx, 5*time.Second)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("waitForDownloadRetry() error = %v, want context.Canceled", err)
	}
	if elapsed := time.Since(started); elapsed > 250*time.Millisecond {
		t.Fatalf("retry wait took %v after cancellation, want it to return promptly", elapsed)
	}
}

func TestInvalidRangeResponseDiscardsClassicPartialResumeState(t *testing.T) {
	const total = int64(6)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "5")
		w.Header().Set("Content-Range", "bytes 1-5/6")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write([]byte("wrong"))
	}))
	defer cdn.Close()

	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", fmt.Sprint(total))
			w.WriteHeader(http.StatusOK)
			return
		}
		http.Redirect(w, r, cdn.URL, http.StatusTemporaryRedirect)
	}))
	defer registry.Close()

	digest := "sha256:" + strings.Repeat("d", 64)
	requestURL, err := url.Parse(registry.URL + "/v2/library/test/blobs/" + digest)
	if err != nil {
		t.Fatal(err)
	}
	blobPath := filepath.Join(t.TempDir(), "blob")
	download := &blobDownload{Name: blobPath, Digest: digest}
	if err := download.Prepare(t.Context(), requestURL, &registryOptions{Insecure: true}); err != nil {
		t.Fatal(err)
	}
	if len(download.Parts) != 1 {
		t.Fatalf("Prepare() created %d parts, want one", len(download.Parts))
	}

	err = download.run(t.Context(), requestURL, &registryOptions{Insecure: true})
	if !errors.Is(err, errInvalidRangeResponse) {
		t.Fatalf("run() error = %v, want errInvalidRangeResponse", err)
	}
	if _, err := os.Stat(blobPath + "-partial"); !os.IsNotExist(err) {
		t.Fatalf("unsafe partial blob remains after invalid range response: %v", err)
	}
	if _, err := os.Stat(blobPath + "-partial-0"); !os.IsNotExist(err) {
		t.Fatalf("unsafe part metadata remains after invalid range response: %v", err)
	}
}

func TestDownloadChunkReturnsWhenTransferCompletes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1")
		w.Header().Set("Content-Range", "bytes 0-0/1")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write([]byte{0})
	}))
	t.Cleanup(server.Close)

	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	download := &blobDownload{
		Name:   filepath.Join(t.TempDir(), "blob"),
		Digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
	}
	part := &blobDownloadPart{Size: 1, blobDownload: download}
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()

	if err := download.downloadChunk(ctx, server.Client(), requestURL, io.Discard, part); err != nil {
		t.Fatalf("downloadChunk() error = %v, want nil", err)
	}
}

func TestDownloadChunkDetectsStallBeforeFirstByte(t *testing.T) {
	requestStarted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(requestStarted)
		w.Header().Set("Content-Length", "1")
		w.Header().Set("Content-Range", "bytes 0-0/1")
		w.WriteHeader(http.StatusPartialContent)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)

	requestURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	download := &blobDownload{Digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000"}
	part := &blobDownloadPart{Size: 1, blobDownload: download}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()

	originalStallTimeout := downloadStallTimeout
	downloadStallTimeout = 50 * time.Millisecond
	t.Cleanup(func() {
		downloadStallTimeout = originalStallTimeout
	})

	started := time.Now()
	err = download.downloadChunk(ctx, server.Client(), requestURL, io.Discard, part)
	elapsed := time.Since(started)

	select {
	case <-requestStarted:
	default:
		t.Fatal("download request did not start")
	}
	if !errors.Is(err, errPartStalled) {
		t.Fatalf("downloadChunk() error = %v after %v, want %v", err, elapsed, errPartStalled)
	}
	if elapsed >= 5*downloadStallTimeout {
		t.Fatalf("downloadChunk() detected the stall after %v, want less than %v", elapsed, 5*downloadStallTimeout)
	}
}

func TestDownloadBlobPanicInPrepareReleasesDigest(t *testing.T) {
	t.Setenv("OLLAMA_MODELS", t.TempDir())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/elsewhere", http.StatusFound)
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	n := model.ParseName(u.Host + "/library/m:latest")
	n.ProtocolScheme = "http"
	digest := "sha256:" + strings.Repeat("1", 64)

	func() {
		defer func() { _ = recover() }()
		_, _ = downloadBlob(t.Context(), downloadOpts{
			n:      n,
			digest: digest,
			regOpts: &registryOptions{Insecure: true, CheckRedirect: func(*http.Request, []*http.Request) error {
				panic("boom")
			}},
			fn: func(api.ProgressResponse) {},
		})
	}()

	if _, ok := blobDownloadManager.Load(digest); ok {
		t.Fatal("digest still registered after Prepare panicked; later pulls of it would hang")
	}
}

func TestRunVerifiesBeforePromotingAndDiscardsBadPartialState(t *testing.T) {
	payload := []byte("bad")
	expectedDigest := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte("good")))

	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprint(len(payload)))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", len(payload)-1, len(payload)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload)
	}))
	t.Cleanup(cdn.Close)

	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, cdn.URL, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(registry.Close)

	requestURL, err := url.Parse(strings.Replace(registry.URL, "127.0.0.1", "localhost", 1))
	if err != nil {
		t.Fatal(err)
	}

	blobPath := filepath.Join(t.TempDir(), "blob")
	download := &blobDownload{
		Name:   blobPath,
		Digest: expectedDigest,
		Total:  int64(len(payload)),
	}
	if err := download.newPart(0, int64(len(payload))); err != nil {
		t.Fatal(err)
	}

	if err := download.run(t.Context(), requestURL, &registryOptions{Insecure: true}); !errors.Is(err, errDigestMismatch) {
		t.Fatalf("run() error = %v, want errDigestMismatch", err)
	}

	for _, path := range []string{blobPath + "-partial", blobPath + "-partial-0", blobPath} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("corrupted download artifact %q remains: %v", path, err)
		}
	}
}

func TestVerifyBlobFile(t *testing.T) {
	directory := t.TempDir()
	payload := []byte("verified blob")
	expectedDigest := fmt.Sprintf("sha256:%x", sha256.Sum256(payload))

	t.Run("matching digest", func(t *testing.T) {
		path := filepath.Join(directory, "matching")
		if err := os.WriteFile(path, payload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := verifyBlobFile(path, expectedDigest); err != nil {
			t.Fatalf("verifyBlobFile() error = %v, want nil", err)
		}
	})

	t.Run("mismatched digest", func(t *testing.T) {
		path := filepath.Join(directory, "mismatched")
		if err := os.WriteFile(path, []byte("corrupted blob"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := verifyBlobFile(path, expectedDigest); !errors.Is(err, errDigestMismatch) {
			t.Fatalf("verifyBlobFile() error = %v, want errDigestMismatch", err)
		}
	})

	t.Run("missing file", func(t *testing.T) {
		if err := verifyBlobFile(filepath.Join(directory, "missing"), expectedDigest); err == nil {
			t.Fatal("verifyBlobFile() succeeded for a missing file")
		}
	})
}
