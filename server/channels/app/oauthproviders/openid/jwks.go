// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package oauthopenid

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/base64"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/pkg/errors"
)

const (
	// jwksTTL is how long a fetched key set is reused.
	jwksTTL = time.Hour
	// jwksMinRefreshInterval bounds how often an unknown key ID makes the key
	// set be fetched again, so forged tokens cannot hammer the provider.
	jwksMinRefreshInterval = time.Minute
	// jwksMaxStale bounds how long a cached key set keeps verifying tokens
	// while the provider's signing keys cannot be fetched again.
	jwksMaxStale = 24 * time.Hour
	// clockSkew is the leeway allowed on exp, iat and nbf.
	clockSkew = 2 * time.Minute
)

var asymmetricMethods = []string{"RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"}
var symmetricMethods = []string{"HS256", "HS384", "HS512"}

type jsonWebKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type jsonWebKeySet struct {
	Keys []jsonWebKey `json:"keys"`
}

type parsedKey struct {
	kid string
	kty string
	key any
}

type cachedKeySet struct {
	keys      []parsedKey
	fetchedAt time.Time
}

func decodeBase64URL(s string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
}

func parseJSONWebKey(k jsonWebKey) (any, error) {
	switch k.Kty {
	case "RSA":
		n, err := decodeBase64URL(k.N)
		if err != nil {
			return nil, errors.Wrap(err, "invalid RSA modulus")
		}
		e, err := decodeBase64URL(k.E)
		if err != nil {
			return nil, errors.Wrap(err, "invalid RSA exponent")
		}
		exponent := new(big.Int).SetBytes(e)
		if len(n) == 0 || !exponent.IsInt64() || exponent.Int64() < 3 || exponent.Int64() > 1<<31-1 {
			return nil, errors.New("invalid RSA key")
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(exponent.Int64())}, nil
	case "EC":
		var curve elliptic.Curve
		switch k.Crv {
		case "P-256":
			curve = elliptic.P256()
		case "P-384":
			curve = elliptic.P384()
		case "P-521":
			curve = elliptic.P521()
		default:
			return nil, fmt.Errorf("unsupported curve %q", k.Crv)
		}
		x, err := decodeBase64URL(k.X)
		if err != nil {
			return nil, errors.Wrap(err, "invalid EC x coordinate")
		}
		y, err := decodeBase64URL(k.Y)
		if err != nil {
			return nil, errors.Wrap(err, "invalid EC y coordinate")
		}
		key := &ecdsa.PublicKey{Curve: curve, X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}
		if !curve.IsOnCurve(key.X, key.Y) {
			return nil, errors.New("EC point is not on the curve")
		}
		return key, nil
	}
	return nil, fmt.Errorf("unsupported key type %q", k.Kty)
}

func (p *Provider) fetchKeySet(jwksURI string) (*cachedKeySet, error) {
	var set jsonWebKeySet
	if err := p.fetchJSON(jwksURI, &set); err != nil {
		return nil, errors.Wrap(err, "failed to fetch the identity provider's signing keys")
	}

	keys := make([]parsedKey, 0, len(set.Keys))
	for _, k := range set.Keys {
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		key, err := parseJSONWebKey(k)
		if err != nil {
			// Skip keys of types we cannot verify with; the provider may
			// publish them alongside the ones it signs ID tokens with.
			continue
		}
		keys = append(keys, parsedKey{kid: k.Kid, kty: k.Kty, key: key})
	}
	return &cachedKeySet{keys: keys, fetchedAt: p.now()}, nil
}

// keysFor returns the keys of jwksURI that may have signed a token with kid,
// fetching the key set again when it is stale or does not have kid.
func (p *Provider) keysFor(jwksURI, kid, kty string) ([]any, error) {
	match := func(set *cachedKeySet) []any {
		var out []any
		for _, k := range set.keys {
			if k.kty != kty {
				continue
			}
			if kid == "" || k.kid == kid {
				out = append(out, k.key)
			}
		}
		return out
	}

	// stale serves a key set that could not be refreshed, for at most
	// jwksMaxStale after it was fetched.
	stale := func(set *cachedKeySet, err error) ([]any, error) {
		if set != nil && p.now().Sub(set.fetchedAt) < jwksMaxStale {
			if keys := match(set); len(keys) > 0 {
				return keys, nil
			}
		}
		return nil, err
	}

	p.mu.RLock()
	cached := p.jwks[jwksURI]
	p.mu.RUnlock()
	if cached != nil && p.now().Sub(cached.fetchedAt) < jwksTTL {
		if keys := match(cached); len(keys) > 0 {
			return keys, nil
		}
	}

	// One refresh at a time, and at most one attempt, successful or not, per
	// jwksMinRefreshInterval, so that neither forged key IDs nor an outage of
	// the provider make every sign-in fetch the key set.
	p.jwksFetchMu.Lock()
	defer p.jwksFetchMu.Unlock()

	p.mu.RLock()
	cached = p.jwks[jwksURI]
	lastAttempt := p.jwksAttempts[jwksURI]
	p.mu.RUnlock()
	now := p.now()
	if cached != nil && now.Sub(cached.fetchedAt) < jwksTTL {
		if keys := match(cached); len(keys) > 0 {
			return keys, nil
		}
	}
	if now.Sub(lastAttempt) < jwksMinRefreshInterval {
		return stale(cached, fmt.Errorf("no signing key matches kid %q", kid))
	}

	p.mu.Lock()
	p.jwksAttempts[jwksURI] = now
	p.mu.Unlock()
	fresh, err := p.fetchKeySet(jwksURI)
	if err != nil {
		return stale(cached, err)
	}
	p.mu.Lock()
	p.jwks[jwksURI] = fresh
	p.mu.Unlock()

	if keys := match(fresh); len(keys) > 0 {
		return keys, nil
	}
	return nil, fmt.Errorf("no signing key matches kid %q", kid)
}

func keyTypeForAlg(alg string) string {
	switch {
	case strings.HasPrefix(alg, "RS"), strings.HasPrefix(alg, "PS"):
		return "RSA"
	case strings.HasPrefix(alg, "ES"):
		return "EC"
	}
	return ""
}

// issuerMatches compares the iss claim with the issuer of the discovery
// document. Microsoft's multi-tenant documents publish a templated issuer.
func issuerMatches(expected string, claims jwt.MapClaims) bool {
	iss, _ := claims["iss"].(string)
	if iss == "" {
		return false
	}
	if strings.Contains(expected, "{tenantid}") {
		tid, _ := claims["tid"].(string)
		if tid == "" {
			return false
		}
		expected = strings.ReplaceAll(expected, "{tenantid}", tid)
	}
	return iss == expected
}

// verifyIDToken checks the signature, issuer, audience and lifetime of an ID
// token issued for the client of v, and returns its claims.
func (p *Provider) verifyIDToken(raw string, v *verifier) (jwt.MapClaims, error) {
	if raw == "" {
		return nil, errors.New("empty ID token")
	}
	if v.clientID == "" {
		return nil, errors.New("no client ID is configured")
	}

	methods := slices.Clone(asymmetricMethods)
	if v.clientSecret != "" {
		methods = append(methods, symmetricMethods...)
	}

	parser := jwt.NewParser(
		jwt.WithValidMethods(methods),
		jwt.WithLeeway(clockSkew),
		jwt.WithExpirationRequired(),
		jwt.WithIssuedAt(),
		jwt.WithAudience(v.clientID),
		jwt.WithTimeFunc(p.now),
	)

	claims := jwt.MapClaims{}
	_, err := parser.ParseWithClaims(raw, claims, func(t *jwt.Token) (any, error) {
		alg := t.Method.Alg()
		if slices.Contains(symmetricMethods, alg) {
			return []byte(v.clientSecret), nil
		}
		kid, _ := t.Header["kid"].(string)
		keys, err := p.keysFor(v.jwksURI, kid, keyTypeForAlg(alg))
		if err != nil {
			return nil, err
		}
		if len(keys) == 1 {
			return keys[0], nil
		}
		set := jwt.VerificationKeySet{}
		for _, k := range keys {
			set.Keys = append(set.Keys, k)
		}
		return set, nil
	})
	if err != nil {
		return nil, errors.Wrap(err, "invalid ID token")
	}

	if !issuerMatches(v.issuer, claims) {
		return nil, errors.New("invalid ID token: unexpected issuer")
	}
	if sub, _ := claims["sub"].(string); sub == "" {
		return nil, errors.New("invalid ID token: missing sub")
	}
	// OpenID Connect Core 3.1.3.7: an authorized party, when present, must be
	// this client.
	if azp, ok := claims["azp"]; ok && azp != v.clientID {
		return nil, errors.New("invalid ID token: unexpected authorized party")
	}
	return claims, nil
}

// verifyIDTokenForAnyClient verifies an ID token against every configured
// client its issuer and audience could belong to.
func (p *Provider) verifyIDTokenForAnyClient(raw string) (jwt.MapClaims, error) {
	unverified := jwt.MapClaims{}
	if _, _, err := jwt.NewParser().ParseUnverified(raw, unverified); err != nil {
		return nil, errors.Wrap(err, "invalid ID token")
	}
	aud, _ := unverified.GetAudience()

	p.mu.RLock()
	var candidates []*verifier
	for _, v := range p.verifiers {
		if issuerMatches(v.issuer, unverified) && slices.Contains(aud, v.clientID) {
			candidates = append(candidates, v)
		}
	}
	p.mu.RUnlock()

	if len(candidates) == 0 {
		return nil, errors.New("invalid ID token: no configured OpenID Connect service matches its issuer and audience")
	}

	var lastErr error
	for _, v := range candidates {
		claims, err := p.verifyIDToken(raw, v)
		if err == nil {
			return claims, nil
		}
		lastErr = err
	}
	return nil, lastErr
}
