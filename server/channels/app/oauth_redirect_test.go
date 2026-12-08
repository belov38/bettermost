// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package app

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOAuthCheckRedirect(t *testing.T) {
	var plainHits atomic.Int32
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plainHits.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer plain.Close()

	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/to-http":
			http.Redirect(w, r, plain.URL+"/token", http.StatusTemporaryRedirect)
		case "/to-https":
			http.Redirect(w, r, "/token", http.StatusPermanentRedirect)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer secure.Close()

	client := secure.Client()
	client.CheckRedirect = oauthCheckRedirect
	post := func(path string) (*http.Response, error) {
		return client.Post(secure.URL+path, "application/x-www-form-urlencoded", strings.NewReader("client_secret=s3cret"))
	}

	t.Run("refuses a redirect from HTTPS to HTTP", func(t *testing.T) {
		_, err := post("/to-http")
		require.ErrorIs(t, err, errOAuthRedirectDowngrade)
		assert.Zero(t, plainHits.Load(), "the credentials must not reach the HTTP endpoint")
	})

	t.Run("follows a redirect that stays on HTTPS", func(t *testing.T) {
		resp, err := post("/to-https")
		require.NoError(t, err)
		resp.Body.Close()
		assert.Equal(t, http.StatusOK, resp.StatusCode)
	})
}
