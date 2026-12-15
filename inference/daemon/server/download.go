package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/ollama/ollama/api"
	"github.com/ollama/ollama/format"
	"github.com/ollama/ollama/manifest"
	"github.com/ollama/ollama/transfer"
	"github.com/ollama/ollama/types/model"
)

const maxRetries = 6

var (
	errMaxRetriesExceeded    = errors.New("max retries exceeded")
	errPartStalled           = errors.New("part stalled")
	errInvalidRangeResponse = errors.New("invalid ranged download response")
	errMaxRedirectsExceeded = errors.New("maximum redirects exceeded (10) for directURL")
)

var blobDownloadManager sync.Map

type blobDownload struct {
	Name   string
	Digest string

	Total     int64
	Completed atomic.Int64

	Parts []*blobDownloadPart

	context.CancelFunc

	done       chan struct{}
	finishOnce             sync.Once
	invalidRangeResponse   atomic.Bool
	err                    error
	references             atomic.Int32
}

type blobDownloadPart struct {
	N         int
	Offset    int64
	Size      int64
	Completed atomic.Int64

	lastUpdatedMu sync.Mutex
	lastUpdated   time.Time

	*blobDownload `json:"-"`
}

type jsonBlobDownloadPart struct {
	N         int
	Offset    int64
	Size      int64
	Completed int64
}

func (p *blobDownloadPart) MarshalJSON() ([]byte, error) {
	return json.Marshal(jsonBlobDownloadPart{
		N:         p.N,
		Offset:    p.Offset,
		Size:      p.Size,
		Completed: p.Completed.Load(),
	})
}

func (p *blobDownloadPart) UnmarshalJSON(b []byte) error {
	var j jsonBlobDownloadPart
	if err := json.Unmarshal(b, &j); err != nil {
		return err
	}
	*p = blobDownloadPart{
		N:      j.N,
		Offset: j.Offset,
		Size:   j.Size,
	}
	p.Completed.Store(j.Completed)
	return nil
}

const (
	numDownloadParts          = 16
	minDownloadPartSize int64 = 100 * format.MegaByte
	maxDownloadPartSize int64 = 1000 * format.MegaByte
)

var downloadStallTimeout = 30 * time.Second

func (p *blobDownloadPart) Name() string {
	return strings.Join([]string{
		p.blobDownload.Name, "partial", strconv.Itoa(p.N),
	}, "-")
}

func (p *blobDownloadPart) StartsAt() int64 {
	return p.Offset + p.Completed.Load()
}

func (p *blobDownloadPart) StopsAt() int64 {
	return p.Offset + p.Size
}

func (p *blobDownloadPart) Write(b []byte) (n int, err error) {
	n = len(b)
	p.blobDownload.Completed.Add(int64(n))
	p.lastUpdatedMu.Lock()
	p.lastUpdated = time.Now()
	p.lastUpdatedMu.Unlock()
	return n, nil
}

func (b *blobDownload) discardPartialState(partFilePaths []string) error {
	for _, partFilePath := range partFilePaths {
		if err := os.Remove(partFilePath); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("remove invalid partial metadata %s: %w", partFilePath, err)
		}
	}
	if err := os.Remove(b.Name + "-partial"); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove invalid partial blob %s: %w", b.Name+"-partial", err)
	}
	b.Parts = nil
	b.Completed.Store(0)
	return nil
}

func (b *blobDownload) Prepare(ctx context.Context, requestURL *url.URL, opts *registryOptions) error {
	partFilePaths, err := filepath.Glob(b.Name + "-partial-*")
	if err != nil {
		return err
	}

	// Always confirm the blob size before restoring partial chunks. Sidecar
	// metadata can be left incomplete if a previous process stops midway
	// through final cleanup; trusting the sum of whatever files remain can
	// produce a truncated or misaligned blob that only fails SHA verification.
	resp, err := makeRequestWithRetry(ctx, http.MethodHead, requestURL, nil, nil, opts)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status code %d while inspecting blob size", resp.StatusCode)
	}
	b.Total, err = strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	if err != nil || b.Total <= 0 {
		return fmt.Errorf("registry returned an invalid Content-Length %q while inspecting blob size", resp.Header.Get("Content-Length"))
	}

	validPartialState := len(partFilePaths) > 0
	var restoredParts []*blobDownloadPart
	seenPartNumbers := make(map[int]struct{}, len(partFilePaths))
	if validPartialState {
		for _, partFilePath := range partFilePaths {
			part, readErr := b.readPart(partFilePath)
			if readErr != nil {
				validPartialState = false
				break
			}
			filePartNumber, numberErr := strconv.Atoi(strings.TrimPrefix(
				filepath.Base(partFilePath), filepath.Base(b.Name)+"-partial-",
			))
			completed := part.Completed.Load()
			_, duplicatePartNumber := seenPartNumbers[part.N]
			if numberErr != nil || filePartNumber != part.N || duplicatePartNumber ||
				part.N < 0 || part.Offset < 0 || part.Size <= 0 ||
				completed < 0 || completed > part.Size ||
				part.Offset > b.Total || part.Size > b.Total-part.Offset {
				validPartialState = false
				break
			}
			seenPartNumbers[part.N] = struct{}{}
			restoredParts = append(restoredParts, part)
		}
	}

	if validPartialState {
		sort.Slice(restoredParts, func(i, j int) bool {
			return restoredParts[i].Offset < restoredParts[j].Offset
		})
		var expectedOffset int64
		for index, part := range restoredParts {
			// run() uses the part index to remove sidecar files after assembly,
			// so restored part numbers must remain contiguous and offset-ordered.
			if part.N != index || part.Offset != expectedOffset {
				validPartialState = false
				break
			}
			expectedOffset += part.Size
		}
		if expectedOffset != b.Total {
			validPartialState = false
		}

		partialBlobInfo, statErr := os.Stat(b.Name + "-partial")
		if statErr != nil || partialBlobInfo.Size() != b.Total {
			validPartialState = false
		}
	}

	if len(partFilePaths) > 0 {
		if validPartialState {
			b.Parts = restoredParts
			for _, part := range b.Parts {
				b.Completed.Add(part.Completed.Load())
			}
		} else {
			slog.Warn("discarding incomplete or inconsistent partial blob state", "digest", b.Digest)
			if err := b.discardPartialState(partFilePaths); err != nil {
				return err
			}
		}
	}

	if len(b.Parts) == 0 {
		size := b.Total / numDownloadParts
		switch {
		case size < minDownloadPartSize:
			size = minDownloadPartSize
		case size > maxDownloadPartSize:
			size = maxDownloadPartSize
		}

		var offset int64
		for offset < b.Total {
			if offset+size > b.Total {
				size = b.Total - offset
			}

			if err := b.newPart(offset, size); err != nil {
				return err
			}

			offset += size
		}
	}

	if len(b.Parts) > 0 {
		slog.Info(fmt.Sprintf("downloading %s in %d %s part(s)", b.Digest[7:19], len(b.Parts), format.HumanBytes(b.Parts[0].Size)))
	}

	return nil
}

func (b *blobDownload) finish(err error) {
	b.finishOnce.Do(func() {
		b.err = err
		close(b.done)
	})
}

func (b *blobDownload) Run(ctx context.Context, requestURL *url.URL, opts *registryOptions) {
	b.finish(b.run(ctx, requestURL, opts))
}

func waitForDownloadRetry(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func newBackoff(maxBackoff time.Duration) func(ctx context.Context) error {
	var n int
	return func(ctx context.Context) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		n++

		// n^2 backoff timer is a little smoother than the
		// common choice of 2^n.
		d := min(time.Duration(n*n)*10*time.Millisecond, maxBackoff)
		// Randomize the delay between 0.5-1.5 x msec, in order
		// to prevent accidental "thundering herd" problems.
		d = time.Duration(float64(d) * (rand.Float64() + 0.5))
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			return nil
		}
	}
}

func (b *blobDownload) run(ctx context.Context, requestURL *url.URL, opts *registryOptions) error {
	defer blobDownloadManager.Delete(b.Digest)
	ctx, b.CancelFunc = context.WithCancel(ctx)

	file, err := os.OpenFile(b.Name+"-partial", os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer file.Close()
	setSparse(file)

	if err := file.Truncate(b.Total); err != nil {
		return fmt.Errorf("size partial blob to %d bytes: %w", b.Total, err)
	}

	directURL, err := func() (*url.URL, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()

		backoff := newBackoff(10 * time.Second)
		for {
			// shallow clone opts to be used in the closure
			// without affecting the outer opts.
			newOpts := new(registryOptions)
			*newOpts = *opts

			newOpts.CheckRedirect = downloadDiscoveryRedirect(requestURL)

			resp, err := makeRequestWithRetry(ctx, http.MethodGet, requestURL, nil, nil, newOpts)
			if err != nil {
				slog.Warn("failed to get direct URL; backing off and retrying", "err", err)
				if err := backoff(ctx); err != nil {
					return nil, err
				}
				continue
			}
			defer resp.Body.Close()
			switch resp.StatusCode {
			case http.StatusOK, http.StatusMovedPermanently, http.StatusFound,
				http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
			default:
				return nil, fmt.Errorf("unexpected status code %d", resp.StatusCode)
			}
			loc, err := resp.Location()
			if err != nil {
				return nil, err
			}
			if err := transfer.ValidateRedirectTarget(ctx, loc, requestURL.String(), opts.Insecure); err != nil {
				return nil, err
			}
			return loc, nil
		}
	}()
	if err != nil {
		return err
	}

	client := transfer.NewRedirectClient(requestURL.String(), opts.Insecure)
	defer client.CloseIdleConnections()

	g, inner := errgroup.WithContext(ctx)
	g.SetLimit(numDownloadParts)
	for i := range b.Parts {
		part := b.Parts[i]
		if part.Completed.Load() == part.Size {
			continue
		}

		g.Go(func() error {
			var err error
			for try := 0; try < maxRetries; try++ {
				w := io.NewOffsetWriter(file, part.StartsAt())
				err = b.downloadChunk(inner, client, directURL, w, part)
				switch {
				case errors.Is(err, context.Canceled), errors.Is(err, syscall.ENOSPC):
					// return immediately if the context is canceled or the device is out of space
					return err
				case errors.Is(err, errInvalidRangeResponse):
					// Repeating a response that misstates or ignores Range cannot repair the chunk.
					return err
				case errors.Is(err, errPartStalled):
					try--
					continue
				case err != nil:
					sleep := time.Second * time.Duration(math.Pow(2, float64(try)))
					slog.Info(fmt.Sprintf("%s part %d attempt %d failed: %v, retrying in %s", b.Digest[7:19], part.N, try, err, sleep))
					if err := waitForDownloadRetry(inner, sleep); err != nil {
						return err
					}
					continue
				default:
					return nil
				}
			}

			return fmt.Errorf("%w: %w", errMaxRetriesExceeded, err)
		})
	}

	if err := g.Wait(); err != nil {
		if errors.Is(err, errInvalidRangeResponse) || b.invalidRangeResponse.Load() {
			// Do not preserve an offset that this registry response proved unsafe
			// to resume from. Close the sparse file before removing it (notably
			// required on Windows), then discard all chunk sidecars.
			if closeErr := file.Close(); closeErr != nil {
				return fmt.Errorf("%w; close partial blob before reset: %v", err, closeErr)
			}
			partPaths := make([]string, 0, len(b.Parts))
			for _, part := range b.Parts {
				partPaths = append(partPaths, part.Name())
			}
			if resetErr := b.discardPartialState(partPaths); resetErr != nil {
				return fmt.Errorf("%w; reset invalid partial state: %v", err, resetErr)
			}
		}
		return err
	}

	// explicitly close the file so we can verify it and rename it
	if err := file.Close(); err != nil {
		return err
	}

	// Validate the assembled bytes before promoting the partial file to a
	// completed blob, so a corrupt blob never enters the shared cache.
	if err := verifyBlobFile(file.Name(), b.Digest); err != nil {
		if errors.Is(err, errDigestMismatch) {
			partPaths := make([]string, 0, len(b.Parts))
			for _, part := range b.Parts {
				partPaths = append(partPaths, part.Name())
			}
			if resetErr := b.discardPartialState(partPaths); resetErr != nil {
				return fmt.Errorf("%v; discard corrupted partial state: %w", err, resetErr)
			}
		}
		return err
	}

	for i := range b.Parts {
		if err := os.Remove(file.Name() + "-" + strconv.Itoa(i)); err != nil {
			return err
		}
	}

	if err := os.Rename(file.Name(), b.Name); err != nil {
		return err
	}

	return nil
}

// downloadDiscoveryRedirect follows only redirects within the original
// registry origin. A new scheme, host, or port must first pass the redirect
// target policy before the blob downloader makes another request.
func downloadDiscoveryRedirect(base *url.URL) func(*http.Request, []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) > 10 {
			return errMaxRedirectsExceeded
		}
		if err := transfer.ValidateRedirectScheme(req.URL, base.String()); err != nil {
			return err
		}
		if sameRegistryOrigin(req.URL, base) {
			return nil
		}
		return http.ErrUseLastResponse
	}
}

func sameRegistryOrigin(a, b *url.URL) bool {
	if a == nil || b == nil || a.Scheme != b.Scheme || !strings.EqualFold(a.Hostname(), b.Hostname()) {
		return false
	}
	port := func(u *url.URL) string {
		if p := u.Port(); p != "" {
			return p
		}
		if u.Scheme == "https" {
			return "443"
		}
		return "80"
	}
	return port(a) == port(b)
}

// validateDownloadRangeResponse rejects servers and intermediaries that ignore or
// misstate a Range request. Copying a 200/full-body response into an offset
// writer can silently assemble a corrupt blob which only fails much later at
// whole-file SHA-256 verification.
func validateDownloadRangeResponse(resp *http.Response, start, end, total int64) error {
	// Some registries do not implement byte ranges. A complete 200 response is
	// safe only when this request is the entire known blob and Content-Length
	// proves that the response contains exactly that blob.
	if resp.StatusCode == http.StatusOK && start == 0 && total > 0 &&
		end+1 == total && (resp.ContentLength < 0 || resp.ContentLength == total) {
		return nil
	}
	if resp.StatusCode == http.StatusOK {
		return fmt.Errorf("%w: registry ignored byte range %d-%d and returned the full blob", errInvalidRangeResponse, start, end)
	}
	if resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("unexpected status code %d for byte range %d-%d (want %d)", resp.StatusCode, start, end, http.StatusPartialContent)
	}

	contentRange := strings.TrimSpace(resp.Header.Get("Content-Range"))
	rangeFields := strings.Fields(contentRange)
	if len(rangeFields) != 2 || !strings.EqualFold(rangeFields[0], "bytes") {
		return fmt.Errorf("%w: invalid Content-Range %q for byte range %d-%d", errInvalidRangeResponse, contentRange, start, end)
	}
	rangeAndTotal := strings.SplitN(rangeFields[1], "/", 2)
	if len(rangeAndTotal) != 2 || rangeAndTotal[1] == "*" {
		return fmt.Errorf("%w: invalid Content-Range %q for byte range %d-%d", errInvalidRangeResponse, contentRange, start, end)
	}
	bounds := strings.SplitN(rangeAndTotal[0], "-", 2)
	if len(bounds) != 2 {
		return fmt.Errorf("%w: invalid Content-Range %q for byte range %d-%d", errInvalidRangeResponse, contentRange, start, end)
	}
	actualStart, startErr := strconv.ParseInt(bounds[0], 10, 64)
	actualEnd, endErr := strconv.ParseInt(bounds[1], 10, 64)
	actualTotal, totalErr := strconv.ParseInt(rangeAndTotal[1], 10, 64)
	if startErr != nil || endErr != nil || totalErr != nil || actualStart < 0 ||
		actualEnd < actualStart || actualTotal <= actualEnd {
		return fmt.Errorf("%w: invalid Content-Range %q for byte range %d-%d", errInvalidRangeResponse, contentRange, start, end)
	}
	if actualStart != start || actualEnd != end {
		return fmt.Errorf("%w: unexpected Content-Range %q (want bytes %d-%d/%d)", errInvalidRangeResponse, contentRange, start, end, total)
	}
	if total > 0 && actualTotal != total {
		return fmt.Errorf("%w: unexpected Content-Range total %d (want %d)", errInvalidRangeResponse, actualTotal, total)
	}
	expectedLength := end - start + 1
	if resp.ContentLength >= 0 && resp.ContentLength != expectedLength {
		return fmt.Errorf("%w: unexpected ranged response length %d (want %d)", errInvalidRangeResponse, resp.ContentLength, expectedLength)
	}
	return nil
}

func (b *blobDownload) downloadChunk(ctx context.Context, client *http.Client, requestURL *url.URL, w io.Writer, part *blobDownloadPart) error {
	g, ctx := errgroup.WithContext(ctx)
	attemptStarted := time.Now()
	transferDone := make(chan struct{})
	g.Go(func() error {
		defer close(transferDone)

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL.String(), nil)
		if err != nil {
			return err
		}
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", part.StartsAt(), part.StopsAt()-1))
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()

		start := part.StartsAt()
		end := part.StopsAt() - 1
		if err := validateDownloadRangeResponse(resp, start, end, b.Total); err != nil {
			if errors.Is(err, errInvalidRangeResponse) {
				b.invalidRangeResponse.Store(true)
			}
			return err
		}

		n, err := io.CopyN(w, io.TeeReader(resp.Body, part), part.Size-part.Completed.Load())
		if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, io.ErrUnexpectedEOF) {
			// rollback progress
			b.Completed.Add(-n)
			return err
		}

		part.Completed.Add(n)
		if err := b.writePart(part.Name(), part); err != nil {
			return err
		}

		// return nil or context.Canceled or UnexpectedEOF (resumable)
		return err
	})

	g.Go(func() error {
		ticker := time.NewTicker(min(time.Second, downloadStallTimeout/2))
		defer ticker.Stop()
		for {
			select {
			case <-transferDone:
				return nil
			case <-ticker.C:
				part.lastUpdatedMu.Lock()
				lastUpdated := part.lastUpdated
				part.lastUpdatedMu.Unlock()
				if lastUpdated.Before(attemptStarted) {
					lastUpdated = attemptStarted
				}

				if time.Since(lastUpdated) > downloadStallTimeout {
					const msg = "%s part %d stalled; retrying. If this persists, press ctrl-c to exit, then 'ollama pull' to find a faster connection."
					slog.Info(fmt.Sprintf(msg, b.Digest[7:19], part.N))
					// reset last updated
					part.lastUpdatedMu.Lock()
					part.lastUpdated = time.Time{}
					part.lastUpdatedMu.Unlock()
					return errPartStalled
				}
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	})

	return g.Wait()
}

func (b *blobDownload) newPart(offset, size int64) error {
	part := blobDownloadPart{blobDownload: b, Offset: offset, Size: size, N: len(b.Parts)}
	if err := b.writePart(part.Name(), &part); err != nil {
		return err
	}

	b.Parts = append(b.Parts, &part)
	return nil
}

func (b *blobDownload) readPart(partName string) (*blobDownloadPart, error) {
	var part blobDownloadPart
	partFile, err := os.Open(partName)
	if err != nil {
		return nil, err
	}
	defer partFile.Close()

	if err := json.NewDecoder(partFile).Decode(&part); err != nil {
		return nil, err
	}

	part.blobDownload = b
	return &part, nil
}

func (b *blobDownload) writePart(partName string, part *blobDownloadPart) error {
	partFile, err := os.OpenFile(partName, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer partFile.Close()

	return json.NewEncoder(partFile).Encode(part)
}

func (b *blobDownload) acquire() {
	b.references.Add(1)
}

func (b *blobDownload) release() {
	if b.references.Add(-1) == 0 && b.CancelFunc != nil {
		b.CancelFunc()
	}
}

func (b *blobDownload) Wait(ctx context.Context, fn func(api.ProgressResponse)) error {
	b.acquire()
	defer b.release()

	ticker := time.NewTicker(60 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-b.done:
			return b.err
		case <-ticker.C:
			fn(api.ProgressResponse{
				Status:    fmt.Sprintf("pulling %s", b.Digest[7:19]),
				Digest:    b.Digest,
				Total:     b.Total,
				Completed: b.Completed.Load(),
			})
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

type downloadOpts struct {
	n       model.Name
	digest  string
	regOpts *registryOptions
	fn      func(api.ProgressResponse)
}

// downloadBlob downloads a blob from the registry and stores it in the blobs directory
func downloadBlob(ctx context.Context, opts downloadOpts) (safeToSkipVerify bool, _ error) {
	if opts.digest == "" {
		return false, fmt.Errorf("%s: %s", opts.n.DisplayNamespaceModel(), "digest is empty")
	}

	fp, err := manifest.BlobsPath(opts.digest)
	if err != nil {
		return false, err
	}

	fi, err := os.Stat(fp)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return false, err
	default:
		opts.fn(api.ProgressResponse{
			Status:    fmt.Sprintf("pulling %s", opts.digest[7:19]),
			Digest:    opts.digest,
			Total:     fi.Size(),
			Completed: fi.Size(),
		})

		return true, nil
	}

	data, ok := blobDownloadManager.LoadOrStore(opts.digest, &blobDownload{
		Name: fp, Digest: opts.digest, done: make(chan struct{}),
	})
	download := data.(*blobDownload)
	if !ok {
		requestURL := opts.n.BaseURL()
		requestURL = requestURL.JoinPath("v2", opts.n.DisplayNamespaceModel(), "blobs", opts.digest)
		// Other pulls may already be waiting on this shared digest while Prepare
		// performs its HEAD request and restores partial-chunk metadata. Every
		// exit from Prepare must close done, including errors and panics, or those
		// waiters can remain blocked forever.
		prepared := false
		defer func() {
			if !prepared {
				blobDownloadManager.CompareAndDelete(opts.digest, download)
				download.finish(errors.New("blob download preparation did not complete"))
			}
		}()
		if err := download.Prepare(ctx, requestURL, opts.regOpts); err != nil {
			blobDownloadManager.CompareAndDelete(opts.digest, download)
			download.finish(err)
			return false, err
		}
		prepared = true

		//nolint:contextcheck
		go download.Run(context.Background(), requestURL, opts.regOpts)
	}

	if err := download.Wait(ctx, opts.fn); err != nil {
		return false, err
	}
	// Newly downloaded blobs have already passed verifyBlobFile before rename.
	return true, nil
}

// verifyBlobFile checks a downloaded blob's SHA-256 before its partial file
// is promoted to the final digest-named path.
func verifyBlobFile(path, expectedDigest string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return fmt.Errorf("hash downloaded blob: %w", err)
	}
	actualDigest := fmt.Sprintf("sha256:%x", hash.Sum(nil))
	if actualDigest != expectedDigest {
		return fmt.Errorf("%w: want %s, got %s", errDigestMismatch, expectedDigest, actualDigest)
	}
	return nil
}
