package transfer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func testClient(origin string) *Client {
	return &Client{Origin: origin, MachineID: "m-1", Retries: 3, Backoff: time.Millisecond}
}

// elsewhere is a second origin that must never be reached.
func elsewhere(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(204)
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func TestPushRefusesALocationOutsideTheOrigin(t *testing.T) {
	other, hits := elsewhere(t)
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", other.URL+"/steal")
		w.WriteHeader(201)
	}))
	defer cerea.Close()
	err := testClient(cerea.URL).Push(context.Background(), "ctk_x", []byte("hello"))
	if !errors.Is(err, ErrOutsideOrigin) {
		t.Fatalf("want ErrOutsideOrigin, got %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("the other origin was reached %d times", hits.Load())
	}
}

func TestRedirectsAreNotFollowed(t *testing.T) {
	other, hits := elsewhere(t)
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/x", http.StatusTemporaryRedirect)
	}))
	defer cerea.Close()
	c := testClient(cerea.URL)
	if err := c.Push(context.Background(), "ctk_x", []byte("hello")); err == nil {
		t.Fatal("push followed a redirect")
	}
	if _, err := c.Pull(context.Background(), "ctk_x", Sum([]byte("hello")), 5, 100); err == nil {
		t.Fatal("pull followed a redirect")
	}
	if hits.Load() != 0 {
		t.Fatalf("the redirect target was reached %d times", hits.Load())
	}
}

func TestRedirectsAreNotFollowedWithACallerClient(t *testing.T) {
	other, hits := elsewhere(t)
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/x", http.StatusFound)
	}))
	defer cerea.Close()
	c := testClient(cerea.URL)
	c.HTTP = &http.Client{Timeout: time.Second}
	_, _ = c.Pull(context.Background(), "ctk_x", Sum([]byte("a")), 1, 100)
	if hits.Load() != 0 {
		t.Fatal("a caller's client followed the redirect")
	}
}

// A creation whose answer was lost: the retry gets 409 with the upload's Location, and goes on from HEAD.
func TestPushResumesFromAConflictOnCreation(t *testing.T) {
	body := []byte("abcdefghij")
	var posts, patches atomic.Int32
	var got []byte
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost:
			posts.Add(1)
			w.Header().Set("Location", UploadPath+"/up1")
			w.WriteHeader(409)
		case r.Method == http.MethodHead:
			w.Header().Set("Upload-Offset", strconv.Itoa(len(got)))
			w.WriteHeader(200)
		case r.Method == http.MethodPatch:
			patches.Add(1)
			b := make([]byte, len(body))
			n, _ := r.Body.Read(b)
			got = append(got, b[:n]...)
			w.Header().Set("Upload-Offset", strconv.Itoa(len(got)))
			w.WriteHeader(204)
		}
	}))
	defer cerea.Close()
	if err := testClient(cerea.URL).Push(context.Background(), "ctk_x", body); err != nil {
		t.Fatal(err)
	}
	if posts.Load() != 1 || patches.Load() != 1 || string(got) != string(body) {
		t.Fatalf("posts=%d patches=%d got=%q", posts.Load(), patches.Load(), got)
	}
}

// The HEAD of a finished upload says offset = size: nothing is sent again.
func TestPushOfACompletedUploadSendsNothing(t *testing.T) {
	body := []byte("abcdefghij")
	var patches atomic.Int32
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			w.Header().Set("Location", UploadPath+"/up1")
			w.WriteHeader(409)
		case http.MethodHead:
			w.Header().Set("Upload-Offset", strconv.Itoa(len(body)))
			w.WriteHeader(200)
		default:
			patches.Add(1)
			w.WriteHeader(204)
		}
	}))
	defer cerea.Close()
	if err := testClient(cerea.URL).Push(context.Background(), "ctk_x", body); err != nil {
		t.Fatal(err)
	}
	if patches.Load() != 0 {
		t.Fatalf("%d patches for a finished upload", patches.Load())
	}
}

// A server that answers 409 to every PATCH and 0 to every HEAD cannot keep the client looping.
func TestPushConflictLoopIsBounded(t *testing.T) {
	var patches atomic.Int32
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			w.Header().Set("Location", UploadPath+"/up1")
			w.WriteHeader(201)
		case http.MethodHead:
			w.Header().Set("Upload-Offset", "0")
			w.WriteHeader(200)
		default:
			patches.Add(1)
			http.Error(w, "bad offset", 409)
		}
	}))
	defer cerea.Close()
	c := testClient(cerea.URL)
	if err := c.Push(context.Background(), "ctk_x", []byte("hello")); err == nil {
		t.Fatal("expected an error")
	}
	// retries+1 per attempt at most, and the error is not retried: well under unbounded.
	if n := patches.Load(); n > int32(c.retries()+1)*int32(c.retries()+1) {
		t.Fatalf("%d patches", n)
	}
}

// A conflict on creation that keeps happening is bounded too.
func TestPushCreationConflictLoopIsBounded(t *testing.T) {
	var posts atomic.Int32
	cerea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			posts.Add(1)
			w.Header().Set("Location", UploadPath+"/up1")
			w.WriteHeader(409)
		default:
			w.Header().Set("Upload-Offset", "0")
			w.WriteHeader(500)
		}
	}))
	defer cerea.Close()
	c := testClient(cerea.URL)
	if err := c.Push(context.Background(), "ctk_x", []byte("hello")); err == nil {
		t.Fatal("expected an error")
	}
	if posts.Load() > 1 {
		t.Fatalf("created again %d times", posts.Load())
	}
}
