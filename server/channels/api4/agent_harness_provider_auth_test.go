// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestIsForwardedHTTPS_RFC7239AndConflicts(t *testing.T) {
	tests := []struct {
		name     string
		headers  map[string][]string
		expected bool
	}{
		{
			name:     "valid X-Forwarded-Proto https",
			headers:  map[string][]string{"X-Forwarded-Proto": {"https"}},
			expected: true,
		},
		{
			name:     "valid RFC 7239 Forwarded proto=https",
			headers:  map[string][]string{"Forwarded": {"for=192.0.2.60;proto=https;by=203.0.113.43"}},
			expected: true,
		},
		{
			name:     "valid RFC 7239 Forwarded quoted proto",
			headers:  map[string][]string{"Forwarded": {`for="[2001:db8:cafe::17]:4711";proto="https"`}},
			expected: true,
		},
		{
			name:     "rejects quoted semicolon and proto=https inside unrelated parameter",
			headers:  map[string][]string{"Forwarded": {`for="192.0.2.1;proto=https"`}},
			expected: false,
		},
		{
			name:     "rejects quoted comma and proto=https inside unrelated parameter",
			headers:  map[string][]string{"Forwarded": {`for="192.0.2.1,proto=https"`}},
			expected: false,
		},
		{
			name:     "rejects escaped quote followed by semicolon proto=https inside quoted value",
			headers:  map[string][]string{"Forwarded": {`for="192.0.2.1\";proto=https"`}},
			expected: false,
		},
		{
			name:     "fails closed on unclosed quote in Forwarded",
			headers:  map[string][]string{"Forwarded": {`for="192.0.2.1;proto=https`}},
			expected: false,
		},
		{
			name: "fails closed on malformed quoted parameter name even when X-Forwarded-Proto is https",
			headers: map[string][]string{
				"X-Forwarded-Proto": {"https"},
				"Forwarded":         {`"proto"=http`},
			},
			expected: false,
		},
		{
			name: "fails closed on invalid token character in parameter name even when X-Forwarded-Proto is https",
			headers: map[string][]string{
				"X-Forwarded-Proto": {"https"},
				"Forwarded":         {`bad name=192.0.2.1`},
			},
			expected: false,
		},
		{
			name: "fails closed on whitespace before equals in Forwarded even when X-Forwarded-Proto is https",
			headers: map[string][]string{
				"X-Forwarded-Proto": {"https"},
				"Forwarded":         {"proto =https"},
			},
			expected: false,
		},
		{
			name: "fails closed on whitespace after equals in Forwarded even when X-Forwarded-Proto is https",
			headers: map[string][]string{
				"X-Forwarded-Proto": {"https"},
				"Forwarded":         {"proto= https"},
			},
			expected: false,
		},
		{
			name: "rejects conflicting X-Forwarded-Proto http and Forwarded proto=https",
			headers: map[string][]string{
				"X-Forwarded-Proto": {"http"},
				"Forwarded":         {"proto=https"},
			},
			expected: false,
		},
		{
			name:     "rejects conflicting multi-hop X-Forwarded-Proto",
			headers:  map[string][]string{"X-Forwarded-Proto": {"https, http"}},
			expected: false,
		},
		{
			name:     "rejects conflicting multi-hop Forwarded",
			headers:  map[string][]string{"Forwarded": {"for=1.2.3.4;proto=https, for=5.6.7.8;proto=http"}},
			expected: false,
		},
		{
			name:     "rejects plaintext without headers",
			headers:  map[string][]string{},
			expected: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/v4/harness/environment/providers/p1/auth/start", nil)
			for k, vals := range tc.headers {
				for _, v := range vals {
					req.Header.Add(k, v)
				}
			}
			assert.Equal(t, tc.expected, isForwardedHTTPS(req))
		})
	}
}

func TestIsExplicitTrustedProxyPeer(t *testing.T) {
	assert.False(t, isExplicitTrustedProxyPeer("127.0.0.1:41234", nil))
	assert.False(t, isExplicitTrustedProxyPeer("10.0.0.5:41234", []string{"127.0.0.1/32"}))
	assert.True(t, isExplicitTrustedProxyPeer("127.0.0.1:41234", []string{"127.0.0.1/32"}))
	assert.True(t, isExplicitTrustedProxyPeer("10.42.0.15:8080", []string{"10.42.0.0/16"}))
	assert.True(t, isExplicitTrustedProxyPeer("[::1]:54321", []string{"::1"}))
	assert.False(t, isExplicitTrustedProxyPeer("203.0.113.10:54321", []string{"10.42.0.0/16", "127.0.0.1"}))
}
