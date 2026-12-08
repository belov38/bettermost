// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

// Package oauthopenid implements sign-in through any OpenID Connect identity
// provider: Keycloak, Authentik, Zitadel, Authelia, Dex, Google, Microsoft
// Entra ID, GitLab and others.
//
// The server routes every SSO service whose scope includes "openid" here
// (see App.getSSOProvider), so this one provider serves the generic OpenID
// Connect service as well as Google, Office 365 and GitLab configured through
// the OpenID Connect page of the System Console. Endpoints are resolved from
// the service's discovery document, and ID tokens are verified against the
// provider's published signing keys.
package oauthopenid

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/httpservice"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

const (
	// discoveryTTL is how long a fetched discovery document is reused.
	discoveryTTL = time.Hour
	// maxDocumentSize caps discovery, JWKS and user info responses.
	maxDocumentSize = 1 << 20
	// defaultHTTPTimeout applies when no HTTP service has been injected.
	defaultHTTPTimeout = 30 * time.Second

	googleDiscoveryEndpoint       = "https://accounts.google.com/.well-known/openid-configuration"
	office365DiscoveryEndpointFmt = "https://login.microsoftonline.com/%s/v2.0/.well-known/openid-configuration"
)

// discoveryDocument is the subset of the OpenID Provider Metadata the
// provider needs.
type discoveryDocument struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	UserinfoEndpoint      string `json:"userinfo_endpoint"`
	JwksURI               string `json:"jwks_uri"`
}

type cachedDiscovery struct {
	doc       *discoveryDocument
	fetchedAt time.Time
}

// verifier is what an ID token issued for one configured client is checked
// against.
type verifier struct {
	issuer       string
	jwksURI      string
	clientID     string
	clientSecret string
}

// Provider is the OpenID Connect OAuth provider.
type Provider struct {
	mu          sync.RWMutex
	httpService httpservice.HTTPService
	discovery   map[string]*cachedDiscovery
	jwks        map[string]*cachedKeySet
	// verifiers maps a discovery endpoint to the verifier of the client last
	// configured with it, so that an ID token can be checked against the
	// service it was issued for.
	verifiers map[string]*verifier
	now       func() time.Time
}

// New returns an OpenID Connect provider. It uses a plain HTTP client until an
// HTTP service is injected with SetHTTPService.
func New() *Provider {
	return &Provider{
		discovery: make(map[string]*cachedDiscovery),
		jwks:      make(map[string]*cachedKeySet),
		verifiers: make(map[string]*verifier),
		now:       time.Now,
	}
}

func init() {
	einterfaces.RegisterOAuthProvider(model.ServiceOpenid, New())
}

var (
	_ einterfaces.OAuthProvider       = (*Provider)(nil)
	_ einterfaces.OAuthClaimsProvider = (*Provider)(nil)
)

// SetHTTPService makes the provider reach identity providers through the
// server's HTTP service, so the same rules about untrusted internal
// connections apply as to the rest of the OAuth exchange.
func (p *Provider) SetHTTPService(hs httpservice.HTTPService) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.httpService = hs
}

func (p *Provider) httpClient() *http.Client {
	p.mu.RLock()
	hs := p.httpService
	p.mu.RUnlock()
	if hs != nil {
		return hs.MakeClient(false)
	}
	return &http.Client{Timeout: defaultHTTPTimeout}
}

// discoveryEndpointFor returns the discovery endpoint configured for service,
// falling back to the well-known one of providers that have a fixed one.
func discoveryEndpointFor(config *model.Config, service string, sso *model.SSOSettings) string {
	if endpoint := strings.TrimSpace(model.SafeDereference(sso.DiscoveryEndpoint)); endpoint != "" {
		return endpoint
	}
	switch service {
	case model.ServiceGoogle:
		return googleDiscoveryEndpoint
	case model.ServiceOffice365:
		if directoryID := strings.TrimSpace(model.SafeDereference(config.Office365Settings.DirectoryId)); directoryID != "" {
			return fmt.Sprintf(office365DiscoveryEndpointFmt, directoryID)
		}
	}
	return ""
}

// GetSSOSettings returns the settings of service with the endpoints left empty
// in the configuration filled in from the service's discovery document. The
// configuration itself is not modified.
func (p *Provider) GetSSOSettings(rctx request.CTX, config *model.Config, service string) (*model.SSOSettings, error) {
	configured := config.GetSSOService(service)
	if configured == nil {
		return nil, fmt.Errorf("unknown SSO service %q", service)
	}

	settings := *configured
	discoveryEndpoint := discoveryEndpointFor(config, service, &settings)
	if discoveryEndpoint == "" {
		if model.SafeDereference(settings.AuthEndpoint) == "" || model.SafeDereference(settings.TokenEndpoint) == "" || model.SafeDereference(settings.UserAPIEndpoint) == "" {
			return nil, fmt.Errorf("no discovery endpoint is configured for %s, and its endpoints are incomplete", service)
		}
		return &settings, nil
	}

	doc, err := p.getDiscovery(discoveryEndpoint)
	if err != nil {
		return nil, err
	}

	settings.DiscoveryEndpoint = new(discoveryEndpoint)
	if model.SafeDereference(settings.AuthEndpoint) == "" {
		settings.AuthEndpoint = new(doc.AuthorizationEndpoint)
	}
	if model.SafeDereference(settings.TokenEndpoint) == "" {
		settings.TokenEndpoint = new(doc.TokenEndpoint)
	}
	if model.SafeDereference(settings.UserAPIEndpoint) == "" {
		settings.UserAPIEndpoint = new(doc.UserinfoEndpoint)
	}

	p.mu.Lock()
	p.verifiers[discoveryEndpoint] = &verifier{
		issuer:       doc.Issuer,
		jwksURI:      doc.JwksURI,
		clientID:     model.SafeDereference(settings.Id),
		clientSecret: model.SafeDereference(settings.Secret),
	}
	p.mu.Unlock()

	return &settings, nil
}

func (p *Provider) getDiscovery(endpoint string) (*discoveryDocument, error) {
	p.mu.RLock()
	cached := p.discovery[endpoint]
	p.mu.RUnlock()
	if cached != nil && p.now().Sub(cached.fetchedAt) < discoveryTTL {
		return cached.doc, nil
	}

	var doc discoveryDocument
	if err := p.fetchJSON(endpoint, &doc); err != nil {
		if cached != nil {
			// Keep signing in against the last known document while the
			// identity provider is briefly unreachable.
			return cached.doc, nil
		}
		return nil, errors.Wrap(err, "failed to fetch the OpenID Connect discovery document")
	}
	if doc.Issuer == "" || doc.AuthorizationEndpoint == "" || doc.TokenEndpoint == "" || doc.JwksURI == "" {
		return nil, errors.New("the OpenID Connect discovery document is missing issuer, authorization_endpoint, token_endpoint or jwks_uri")
	}

	p.mu.Lock()
	p.discovery[endpoint] = &cachedDiscovery{doc: &doc, fetchedAt: p.now()}
	p.mu.Unlock()
	return &doc, nil
}

func (p *Provider) fetchJSON(url string, v any) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := p.httpClient().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDocumentSize))
		return fmt.Errorf("unexpected status %d from %s", resp.StatusCode, url)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDocumentSize))
	if err != nil {
		return err
	}
	return json.Unmarshal(body, v)
}

// GetUserFromIdToken verifies an ID token issued for one of the configured
// services and returns the user it describes. The returned user carries the
// verified claims for GetUserFromJSON.
func (p *Provider) GetUserFromIdToken(_ request.CTX, idToken string) (*model.User, error) {
	claims, err := p.verifyIDTokenForAnyClient(strings.TrimSpace(idToken))
	if err != nil {
		return nil, err
	}
	user := userFromClaims(claims, nil)
	if user.AuthData == nil || *user.AuthData == "" {
		return nil, errors.New("the ID token has no sub claim")
	}
	encoded, err := json.Marshal(map[string]any(claims))
	if err != nil {
		return nil, errors.Wrap(err, "failed to encode the ID token claims")
	}
	user.Props = model.StringMap{tokenClaimsProp: string(encoded)}
	return user, nil
}

// GetUserFromJSON builds the user from the user info response merged over the
// claims of the verified ID token, if any.
func (p *Provider) GetUserFromJSON(_ request.CTX, data io.Reader, tokenUser *model.User, settings *model.SSOSettings) (*model.User, error) {
	var userInfo map[string]any
	if err := json.NewDecoder(io.LimitReader(data, maxDocumentSize)).Decode(&userInfo); err != nil {
		return nil, errors.Wrap(err, "failed to parse the user info response")
	}

	claims := tokenClaims(tokenUser)
	if claims == nil {
		claims = map[string]any{}
	} else if tokenSub, sub := claimString(claims, "sub"), claimString(userInfo, "sub"); sub != "" && sub != tokenSub {
		// OpenID Connect Core 5.3.2: the user info response must not be used
		// when its sub differs from the ID token's.
		return nil, errors.New("the sub claim of the user info response does not match the ID token")
	}
	maps.Copy(claims, userInfo)

	user := userFromClaims(claims, settings)
	if user.AuthData == nil || *user.AuthData == "" {
		return nil, errors.New("the identity provider did not return a sub claim")
	}
	if user.Email == "" {
		return nil, errors.New("the identity provider did not return an email claim; make sure the email scope is granted")
	}
	return user, nil
}

// IsSameUser reports whether an account found by email belongs to the user
// the identity provider just authenticated.
func (p *Provider) IsSameUser(_ request.CTX, dbUser, oauthUser *model.User) bool {
	if dbUser == nil || oauthUser == nil || dbUser.AuthData == nil || oauthUser.AuthData == nil {
		return false
	}
	return dbUser.AuthService == oauthUser.AuthService && *dbUser.AuthData != "" && *dbUser.AuthData == *oauthUser.AuthData
}

// GetClaimValues returns the values of claimPaths, read from the verified ID
// token merged with the user info response, the latter winning on conflict.
func (p *Provider) GetClaimValues(rctx request.CTX, in einterfaces.OAuthClaimsInput, claimPaths []string) (map[string][]string, error) {
	claims := map[string]any{}

	if in.IDToken != "" {
		if in.Config == nil {
			return nil, errors.New("no configuration to verify the ID token against")
		}
		settings, err := p.GetSSOSettings(rctx, in.Config, in.Service)
		if err != nil {
			return nil, err
		}
		p.mu.RLock()
		v := p.verifiers[discoveryEndpointFor(in.Config, in.Service, settings)]
		p.mu.RUnlock()
		if v == nil {
			return nil, errors.New("no discovery document to verify the ID token against")
		}
		tokenClaims, err := p.verifyIDToken(strings.TrimSpace(in.IDToken), v)
		if err != nil {
			return nil, err
		}
		maps.Copy(claims, tokenClaims)
	}

	if len(in.UserInfo) > 0 {
		var userInfo map[string]any
		if err := json.Unmarshal(in.UserInfo, &userInfo); err != nil {
			return nil, errors.Wrap(err, "failed to parse the user info response")
		}
		if tokenSub, ok := claims["sub"]; ok {
			if sub, ok := userInfo["sub"]; ok && sub != tokenSub {
				return nil, errors.New("the sub claim of the user info response does not match the ID token")
			}
		}
		maps.Copy(claims, userInfo)
	}

	values := make(map[string][]string, len(claimPaths))
	for _, path := range claimPaths {
		if vals := claimValues(lookupClaim(claims, path)); len(vals) > 0 {
			values[path] = vals
		}
	}
	return values, nil
}
