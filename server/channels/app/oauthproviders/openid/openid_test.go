// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package oauthopenid

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

const (
	testClientID     = "bettermost"
	testClientSecret = "s3cret"
)

// fakeIdP is a minimal OpenID Connect provider serving a discovery document
// and a key set.
type fakeIdP struct {
	server       *httptest.Server
	issuer       string // overrides the issuer in the discovery document
	rsaKey       *rsa.PrivateKey
	rsaKid       string
	ecKey        *ecdsa.PrivateKey
	jwksRequests atomic.Int32
}

func newFakeIdP(t *testing.T) *fakeIdP {
	t.Helper()
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	idp := &fakeIdP{rsaKey: rsaKey, rsaKid: "rsa-1", ecKey: ecKey}
	mux := http.NewServeMux()
	mux.HandleFunc("/realms/test/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		base := idp.server.URL + "/realms/test"
		issuer := base
		if idp.issuer != "" {
			issuer = idp.issuer
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"issuer":                 issuer,
			"authorization_endpoint": base + "/protocol/openid-connect/auth",
			"token_endpoint":         base + "/protocol/openid-connect/token",
			"userinfo_endpoint":      base + "/protocol/openid-connect/userinfo",
			"jwks_uri":               base + "/protocol/openid-connect/certs",
		})
	})
	mux.HandleFunc("/realms/test/protocol/openid-connect/certs", func(w http.ResponseWriter, r *http.Request) {
		idp.jwksRequests.Add(1)
		b64 := func(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
		pad := func(i *big.Int) []byte {
			out := make([]byte, 32)
			return i.FillBytes(out)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{
			{"kty": "RSA", "kid": idp.rsaKid, "use": "sig", "alg": "RS256",
				"n": b64(idp.rsaKey.N.Bytes()), "e": b64(big.NewInt(int64(idp.rsaKey.E)).Bytes())},
			{"kty": "EC", "kid": "ec-1", "use": "sig", "crv": "P-256",
				"x": b64(pad(idp.ecKey.X)), "y": b64(pad(idp.ecKey.Y))},
			{"kty": "RSA", "kid": "enc-1", "use": "enc", "n": "AQAB", "e": "AQAB"},
		}})
	})
	idp.server = httptest.NewServer(mux)
	t.Cleanup(idp.server.Close)
	return idp
}

func (idp *fakeIdP) discoveryURL() string {
	return idp.server.URL + "/realms/test/.well-known/openid-configuration"
}

func (idp *fakeIdP) issuerURL() string {
	return idp.server.URL + "/realms/test"
}

func (idp *fakeIdP) claims(overrides map[string]any) jwt.MapClaims {
	now := time.Now()
	c := jwt.MapClaims{
		"iss":                idp.issuerURL(),
		"aud":                testClientID,
		"azp":                testClientID,
		"sub":                "f1b2c3d4-0000-4000-8000-000000000001",
		"exp":                now.Add(5 * time.Minute).Unix(),
		"iat":                now.Unix(),
		"email":              "Jane.Doe@Example.com",
		"preferred_username": "jdoe",
		"given_name":         "Jane",
		"family_name":        "Doe",
	}
	for k, v := range overrides {
		if v == nil {
			delete(c, k)
			continue
		}
		c[k] = v
	}
	return c
}

func (idp *fakeIdP) signRSA(t *testing.T, claims jwt.MapClaims) string {
	t.Helper()
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	tok.Header["kid"] = idp.rsaKid
	s, err := tok.SignedString(idp.rsaKey)
	require.NoError(t, err)
	return s
}

func testConfig(idp *fakeIdP) *model.Config {
	cfg := &model.Config{}
	cfg.SetDefaults()
	cfg.OpenIdSettings.Enable = new(true)
	cfg.OpenIdSettings.Id = new(testClientID)
	cfg.OpenIdSettings.Secret = new(testClientSecret)
	cfg.OpenIdSettings.Scope = new(model.OpenidSettingsDefaultScope)
	cfg.OpenIdSettings.DiscoveryEndpoint = new(idp.discoveryURL())
	return cfg
}

func setup(t *testing.T) (*Provider, *fakeIdP, *model.Config, request.CTX) {
	t.Helper()
	idp := newFakeIdP(t)
	cfg := testConfig(idp)
	p := New()
	rctx := request.TestContext(t)
	_, err := p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
	require.NoError(t, err)
	return p, idp, cfg, rctx
}

func TestGetSSOSettings(t *testing.T) {
	t.Run("fills endpoints from discovery without changing the configuration", func(t *testing.T) {
		idp := newFakeIdP(t)
		cfg := testConfig(idp)
		p := New()

		settings, err := p.GetSSOSettings(request.TestContext(t), cfg, model.ServiceOpenid)
		require.NoError(t, err)
		assert.Equal(t, idp.issuerURL()+"/protocol/openid-connect/auth", *settings.AuthEndpoint)
		assert.Equal(t, idp.issuerURL()+"/protocol/openid-connect/token", *settings.TokenEndpoint)
		assert.Equal(t, idp.issuerURL()+"/protocol/openid-connect/userinfo", *settings.UserAPIEndpoint)
		assert.Equal(t, testClientID, *settings.Id)

		assert.Empty(t, *cfg.OpenIdSettings.AuthEndpoint)
		assert.Empty(t, *cfg.OpenIdSettings.TokenEndpoint)
		assert.Empty(t, *cfg.OpenIdSettings.UserAPIEndpoint)
	})

	t.Run("keeps endpoints set explicitly", func(t *testing.T) {
		idp := newFakeIdP(t)
		cfg := testConfig(idp)
		cfg.OpenIdSettings.UserAPIEndpoint = new("https://idp.example.com/custom/userinfo")

		settings, err := New().GetSSOSettings(request.TestContext(t), cfg, model.ServiceOpenid)
		require.NoError(t, err)
		assert.Equal(t, "https://idp.example.com/custom/userinfo", *settings.UserAPIEndpoint)
		assert.Equal(t, idp.issuerURL()+"/protocol/openid-connect/token", *settings.TokenEndpoint)
	})

	t.Run("fails without a discovery endpoint, even with explicit endpoints", func(t *testing.T) {
		idp := newFakeIdP(t)
		cfg := testConfig(idp)
		cfg.OpenIdSettings.DiscoveryEndpoint = new("")
		cfg.OpenIdSettings.AuthEndpoint = new(idp.issuerURL() + "/protocol/openid-connect/auth")
		cfg.OpenIdSettings.TokenEndpoint = new(idp.issuerURL() + "/protocol/openid-connect/token")
		cfg.OpenIdSettings.UserAPIEndpoint = new(idp.issuerURL() + "/protocol/openid-connect/userinfo")

		_, err := New().GetSSOSettings(request.TestContext(t), cfg, model.ServiceOpenid)
		require.Error(t, err)
	})

	t.Run("rejects an HTTPS discovery document pointing at HTTP endpoints", func(t *testing.T) {
		doc := &discoveryDocument{
			Issuer:                "https://idp.example.com",
			AuthorizationEndpoint: "https://idp.example.com/auth",
			TokenEndpoint:         "http://idp.example.com/token",
			JwksURI:               "https://idp.example.com/certs",
		}
		require.Error(t, checkNoDowngrade("https://idp.example.com/.well-known/openid-configuration", doc))
		require.NoError(t, checkNoDowngrade("http://localhost:8080/.well-known/openid-configuration", doc))
		doc.TokenEndpoint = "https://idp.example.com/token"
		require.NoError(t, checkNoDowngrade("https://idp.example.com/.well-known/openid-configuration", doc))
	})

	t.Run("fails on an unreachable discovery endpoint", func(t *testing.T) {
		idp := newFakeIdP(t)
		cfg := testConfig(idp)
		cfg.OpenIdSettings.DiscoveryEndpoint = new(idp.server.URL + "/missing")

		_, err := New().GetSSOSettings(request.TestContext(t), cfg, model.ServiceOpenid)
		require.Error(t, err)
	})

	t.Run("bounds fallback when discovery cannot be refreshed", func(t *testing.T) {
		idp := newFakeIdP(t)
		cfg := testConfig(idp)
		p := New()
		rctx := request.TestContext(t)
		fetchedAt := time.Now()
		p.now = func() time.Time { return fetchedAt }

		settings, err := p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
		require.NoError(t, err)
		idp.server.Close()

		p.now = func() time.Time { return fetchedAt.Add(24*time.Hour - time.Second) }
		cached, err := p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
		require.NoError(t, err)
		assert.Equal(t, settings.TokenEndpoint, cached.TokenEndpoint)

		p.now = func() time.Time { return fetchedAt.Add(24 * time.Hour) }
		_, err = p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
		require.ErrorContains(t, err, "failed to fetch the OpenID Connect discovery document")
	})

	t.Run("derives the Entra ID discovery endpoint from the directory ID", func(t *testing.T) {
		cfg := &model.Config{}
		cfg.SetDefaults()
		cfg.Office365Settings.DirectoryId = new("contoso-tenant")
		assert.Equal(t,
			"https://login.microsoftonline.com/contoso-tenant/v2.0/.well-known/openid-configuration",
			discoveryEndpointFor(cfg, model.ServiceOffice365, cfg.Office365Settings.SSOSettings()))
		assert.Equal(t, googleDiscoveryEndpoint, discoveryEndpointFor(cfg, model.ServiceGoogle, &cfg.GoogleSettings))
	})
}

func TestGetUserFromIdToken(t *testing.T) {
	p, idp, _, rctx := setup(t)

	t.Run("valid RS256 token", func(t *testing.T) {
		user, err := p.GetUserFromIdToken(rctx, idp.signRSA(t, idp.claims(nil)))
		require.NoError(t, err)
		assert.Equal(t, "f1b2c3d4-0000-4000-8000-000000000001", *user.AuthData)
		assert.Equal(t, "jane.doe@example.com", user.Email)
		assert.NotEmpty(t, user.Props[tokenClaimsProp])
	})

	t.Run("valid ES256 token", func(t *testing.T) {
		tok := jwt.NewWithClaims(jwt.SigningMethodES256, idp.claims(nil))
		tok.Header["kid"] = "ec-1"
		raw, err := tok.SignedString(idp.ecKey)
		require.NoError(t, err)
		_, err = p.GetUserFromIdToken(rctx, raw)
		require.NoError(t, err)
	})

	t.Run("valid HS256 token signed with the client secret", func(t *testing.T) {
		raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, idp.claims(nil)).SignedString([]byte(testClientSecret))
		require.NoError(t, err)
		_, err = p.GetUserFromIdToken(rctx, raw)
		require.NoError(t, err)
	})

	rejected := map[string]func() string{
		"wrong audience": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"aud": "someone-else", "azp": nil}))
		},
		"wrong issuer": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"iss": "https://evil.example.com"}))
		},
		"expired": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"exp": time.Now().Add(-time.Hour).Unix()}))
		},
		"no expiry": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"exp": nil}))
		},
		"foreign authorized party": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"azp": "other-client"}))
		},
		"empty authorized party": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"azp": ""}))
		},
		"non-string authorized party": func() string {
			return idp.signRSA(t, idp.claims(map[string]any{"azp": 42}))
		},
		"signed by another key": func() string {
			other, err := rsa.GenerateKey(rand.Reader, 2048)
			require.NoError(t, err)
			tok := jwt.NewWithClaims(jwt.SigningMethodRS256, idp.claims(nil))
			tok.Header["kid"] = idp.rsaKid
			s, err := tok.SignedString(other)
			require.NoError(t, err)
			return s
		},
		"HS256 signed with a guessed secret": func() string {
			s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, idp.claims(nil)).SignedString([]byte("guess"))
			require.NoError(t, err)
			return s
		},
		"unsigned": func() string {
			s, err := jwt.NewWithClaims(jwt.SigningMethodNone, idp.claims(nil)).SignedString(jwt.UnsafeAllowNoneSignatureType)
			require.NoError(t, err)
			return s
		},
		"tampered payload": func() string {
			parts := strings.Split(idp.signRSA(t, idp.claims(nil)), ".")
			forged, err := json.Marshal(idp.claims(map[string]any{"sub": "admin"}))
			require.NoError(t, err)
			parts[1] = base64.RawURLEncoding.EncodeToString(forged)
			return strings.Join(parts, ".")
		},
	}
	for name, token := range rejected {
		t.Run("rejects "+name, func(t *testing.T) {
			_, err := p.GetUserFromIdToken(rctx, token())
			require.Error(t, err)
		})
	}

	t.Run("fetches the key set again after a key rotation", func(t *testing.T) {
		before := idp.jwksRequests.Load()
		newKey, err := rsa.GenerateKey(rand.Reader, 2048)
		require.NoError(t, err)
		idp.rsaKey, idp.rsaKid = newKey, "rsa-2"
		// The cached key set is older than the minimum refresh interval.
		p.now = func() time.Time { return time.Now().Add(2 * jwksMinRefreshInterval) }
		defer func() { p.now = time.Now }()

		claims := idp.claims(map[string]any{
			"exp": time.Now().Add(2*jwksMinRefreshInterval + time.Minute).Unix(),
			"iat": time.Now().Add(2 * jwksMinRefreshInterval).Unix(),
		})
		_, err = p.GetUserFromIdToken(rctx, idp.signRSA(t, claims))
		require.NoError(t, err)
		assert.Greater(t, idp.jwksRequests.Load(), before)
	})
}

func TestKeySetRefresh(t *testing.T) {
	p, idp, _, rctx := setup(t)
	_, err := p.GetUserFromIdToken(rctx, idp.signRSA(t, idp.claims(nil)))
	require.NoError(t, err)
	require.EqualValues(t, 1, idp.jwksRequests.Load())

	at := func(d time.Duration) {
		p.now = func() time.Time { return time.Now().Add(d) }
	}
	tokenAt := func(d time.Duration) string {
		return idp.signRSA(t, idp.claims(map[string]any{
			"exp": time.Now().Add(d + 5*time.Minute).Unix(),
			"iat": time.Now().Add(d).Unix(),
		}))
	}
	t.Cleanup(func() { p.now = time.Now })

	t.Run("throttles refreshes for unknown key IDs, concurrent or not", func(t *testing.T) {
		at(2 * jwksMinRefreshInterval)
		var wg sync.WaitGroup
		for range 10 {
			wg.Go(func() {
				_, _ = p.keysFor(idp.issuerURL()+"/protocol/openid-connect/certs", "unknown", "RSA")
			})
		}
		wg.Wait()
		assert.EqualValues(t, 2, idp.jwksRequests.Load())
	})

	// Make the key set unreachable: refreshes fail from here on.
	jwksURI := idp.issuerURL() + "/protocol/openid-connect/certs"
	p.mu.Lock()
	for k, v := range p.verifiers {
		v2 := *v
		v2.jwksURI = idp.server.URL + "/gone"
		p.verifiers[k] = &v2
		p.jwks[v2.jwksURI] = p.jwks[jwksURI]
	}
	p.mu.Unlock()

	t.Run("keeps a stale key set while the provider is unreachable", func(t *testing.T) {
		at(3 * jwksTTL)
		_, err := p.GetUserFromIdToken(rctx, tokenAt(3*jwksTTL))
		require.NoError(t, err)
	})

	t.Run("stops trusting a key set that could not be refreshed for too long", func(t *testing.T) {
		at(jwksMaxStale + time.Hour)
		_, err := p.GetUserFromIdToken(rctx, tokenAt(jwksMaxStale+time.Hour))
		require.Error(t, err)
	})
}

func TestEntraIDTenantIssuer(t *testing.T) {
	idp := newFakeIdP(t)
	idp.issuer = "https://login.microsoftonline.com/{tenantid}/v2.0"
	cfg := testConfig(idp)
	p := New()
	rctx := request.TestContext(t)
	_, err := p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
	require.NoError(t, err)

	claims := idp.claims(map[string]any{
		"iss": "https://login.microsoftonline.com/tenant-1/v2.0",
		"tid": "tenant-1",
		"oid": "00000000-0000-0000-0000-0000000000aa",
	})
	user, err := p.GetUserFromIdToken(rctx, idp.signRSA(t, claims))
	require.NoError(t, err)
	assert.Equal(t, "00000000-0000-0000-0000-0000000000aa", *user.AuthData, "Entra ID users are keyed by object ID")

	noSub := maps.Clone(claims)
	delete(noSub, "sub")
	_, err = p.GetUserFromIdToken(rctx, idp.signRSA(t, noSub))
	require.Error(t, err, "an ID token without sub is rejected even when keyed by object ID")

	claims["tid"] = "tenant-2"
	_, err = p.GetUserFromIdToken(rctx, idp.signRSA(t, claims))
	require.Error(t, err, "issuer must match the token's tenant")
}

func TestGetUserFromJSON(t *testing.T) {
	p, idp, cfg, rctx := setup(t)
	settings, err := p.GetSSOSettings(rctx, cfg, model.ServiceOpenid)
	require.NoError(t, err)
	const sub = "f1b2c3d4-0000-4000-8000-000000000001"
	tokenUser := func(t *testing.T, overrides map[string]any) *model.User {
		t.Helper()
		u, err := p.GetUserFromIdToken(rctx, idp.signRSA(t, idp.claims(overrides)))
		require.NoError(t, err)
		return u
	}

	t.Run("completes ID token claims with user info", func(t *testing.T) {
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"`+sub+`","given_name":"Janet"}`), tokenUser(t, nil), settings)
		require.NoError(t, err)
		assert.Equal(t, sub, *user.AuthData)
		assert.Equal(t, "jane.doe@example.com", user.Email)
		assert.Equal(t, "jane.doe", user.Username)
		assert.Equal(t, "Janet", user.FirstName, "user info wins")
		assert.Equal(t, "Doe", user.LastName)
		assert.Empty(t, user.AuthService, "the app sets the service")
		assert.Empty(t, user.Props)
	})

	t.Run("splits the name claim", func(t *testing.T) {
		u := tokenUser(t, map[string]any{"given_name": nil, "family_name": nil, "name": "Bob van Dijk"})
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{}`), u, settings)
		require.NoError(t, err)
		assert.Equal(t, "Bob", user.FirstName)
		assert.Equal(t, "van Dijk", user.LastName)
	})

	t.Run("signs in from the ID token alone without user info", func(t *testing.T) {
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{}`), tokenUser(t, nil), settings)
		require.NoError(t, err)
		assert.Equal(t, sub, *user.AuthData)
		assert.Equal(t, "jane.doe@example.com", user.Email)
	})

	t.Run("uses the preferred username when enabled", func(t *testing.T) {
		s := *settings
		s.UsePreferredUsername = new(true)
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"`+sub+`","preferred_username":"bobby@corp"}`), tokenUser(t, nil), &s)
		require.NoError(t, err)
		assert.Equal(t, "bobby", user.Username)
	})

	t.Run("keeps sub exactly as issued", func(t *testing.T) {
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{}`), tokenUser(t, map[string]any{"sub": " alice"}), settings)
		require.NoError(t, err)
		assert.Equal(t, " alice", *user.AuthData)
	})

	t.Run("keys other providers by sub even with an oid claim", func(t *testing.T) {
		user, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"`+sub+`","oid":"from-user-info"}`), tokenUser(t, map[string]any{"oid": "object-id"}), settings)
		require.NoError(t, err)
		assert.Equal(t, sub, *user.AuthData)
	})

	t.Run("rejects user info about another subject", func(t *testing.T) {
		_, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"someone-else","email":"x@example.com"}`), tokenUser(t, nil), settings)
		require.Error(t, err)
	})

	t.Run("rejects user info without a subject", func(t *testing.T) {
		_, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"email":"x@example.com"}`), tokenUser(t, nil), settings)
		require.Error(t, err)
	})

	t.Run("requires an ID token and an email", func(t *testing.T) {
		_, err := p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"abc","email":"x@example.com"}`), nil, settings)
		require.Error(t, err)
		_, err = p.GetUserFromJSON(rctx, strings.NewReader(`{"sub":"`+sub+`"}`), tokenUser(t, map[string]any{"email": nil}), settings)
		require.Error(t, err)
		_, err = p.GetUserFromJSON(rctx, strings.NewReader(`not json`), tokenUser(t, nil), settings)
		require.Error(t, err)
	})
}

func TestIsSameUser(t *testing.T) {
	p := New()
	rctx := request.TestContext(t)
	u := func(service, authData string) *model.User {
		return &model.User{AuthService: service, AuthData: new(authData)}
	}
	assert.True(t, p.IsSameUser(rctx, u(model.ServiceOpenid, "a"), u(model.ServiceOpenid, "a")))
	assert.False(t, p.IsSameUser(rctx, u(model.ServiceOpenid, "a"), u(model.ServiceOpenid, "b")))
	assert.False(t, p.IsSameUser(rctx, u(model.ServiceGitlab, "a"), u(model.ServiceOpenid, "a")))
	assert.False(t, p.IsSameUser(rctx, u(model.ServiceOpenid, ""), u(model.ServiceOpenid, "")))
	assert.False(t, p.IsSameUser(rctx, &model.User{}, u(model.ServiceOpenid, "a")))
}

func TestGetClaimValues(t *testing.T) {
	p, idp, cfg, rctx := setup(t)

	idToken := idp.signRSA(t, idp.claims(map[string]any{
		"realm_access":                   map[string]any{"roles": []any{"admin", "dev", 7, map[string]any{}}},
		"https://example.com/department": "R&D",
		"department":                     "from-token",
	}))
	userInfo := []byte(`{"sub":"f1b2c3d4-0000-4000-8000-000000000001","department":"Engineering","active":true,"empty":""}`)

	values, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
		Service: model.ServiceOpenid, UserInfo: userInfo, IDToken: idToken, Config: cfg,
	}, []string{"department", "realm_access.roles", "https://example.com/department", "active", "empty", "missing", "realm_access"})
	require.NoError(t, err)
	assert.Equal(t, map[string][]string{
		"department":                     {"Engineering"},
		"realm_access.roles":             {"admin", "dev", "7"},
		"https://example.com/department": {"R&D"},
		"active":                         {"true"},
	}, values)

	t.Run("rejects an unverifiable ID token", func(t *testing.T) {
		_, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
			Service: model.ServiceOpenid, UserInfo: userInfo, IDToken: idToken + "x", Config: cfg,
		}, []string{"department"})
		require.Error(t, err)
	})

	t.Run("rejects user info about another subject", func(t *testing.T) {
		_, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
			Service: model.ServiceOpenid, UserInfo: []byte(`{"sub":"other"}`), IDToken: idToken, Config: cfg,
		}, []string{"department"})
		require.Error(t, err)
	})

	t.Run("rejects user info without a subject", func(t *testing.T) {
		_, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
			Service: model.ServiceOpenid, UserInfo: []byte(`{"department":"Sales"}`), IDToken: idToken, Config: cfg,
		}, []string{"department"})
		require.Error(t, err)
	})

	t.Run("rejects an ID token without a subject", func(t *testing.T) {
		_, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
			Service: model.ServiceOpenid, IDToken: idp.signRSA(t, idp.claims(map[string]any{"sub": nil})), Config: cfg,
		}, []string{"department"})
		require.Error(t, err)
	})

	t.Run("requires an ID token", func(t *testing.T) {
		_, err := p.GetClaimValues(rctx, einterfaces.OAuthClaimsInput{
			Service: model.ServiceOpenid, UserInfo: userInfo, Config: cfg,
		}, []string{"department"})
		require.Error(t, err)
	})
}

func TestFetchRefusesRedirectDowngrade(t *testing.T) {
	var plainHits atomic.Int32
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plainHits.Add(1)
		_, _ = w.Write([]byte(`{"keys":[]}`))
	}))
	defer plain.Close()
	secure := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/to-http" {
			http.Redirect(w, r, plain.URL+"/certs", http.StatusFound)
			return
		}
		http.Redirect(w, r, "/final", http.StatusFound)
	}))
	defer secure.Close()

	p := New()
	var v map[string]any
	err := p.fetchJSONWith(secure.Client(), secure.URL+"/to-http", &v)
	require.ErrorIs(t, err, errRedirectDowngrade)
	assert.Zero(t, plainHits.Load())

	var doc map[string]any
	require.NoError(t, p.fetchJSONWith(&http.Client{}, plain.URL+"/certs", &doc), "HTTP-only providers stay allowed")
}
