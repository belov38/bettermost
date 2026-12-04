// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
)

const (
	DefaultTailscaleSocketPath  = "/var/run/tailscale/tailscaled.sock"
	defaultTailscaleLocalAPIURL = "http://local-tailscaled.sock"
	defaultTailscaleTimeout     = 5 * time.Second
	maxTailscaleWhoIsBodyBytes  = 512 * 1024
)

var (
	ErrTailscaleWhoIsUnavailable = errors.New("tailscale localapi whois unavailable")
	ErrTailscalePeerForbidden    = errors.New("tailscale peer does not match environment policy")
)

// TailscalePeerIdentity holds verified node metadata returned by Tailscale/Headscale LocalAPI WhoIs.
type TailscalePeerIdentity struct {
	NodeID       string   `json:"node_id"`
	NodeName     string   `json:"node_name"`
	ComputedName string   `json:"computed_name"`
	LoginName    string   `json:"login_name,omitempty"`
	Tags         []string `json:"tags,omitempty"`
}

// TailscalePeerVerifier authenticates a runner WebSocket peer via Tailscale/Headscale WhoIs.
type TailscalePeerVerifier interface {
	VerifyPeer(ctx context.Context, remoteAddr string, env *model.AgentEnvironment) (*TailscalePeerIdentity, error)
}

// LocalAPITailscaleConfig configures LocalAPITailscaleVerifier.
type LocalAPITailscaleConfig struct {
	// SocketPath is the Unix domain socket path for tailscaled (defaults to /var/run/tailscale/tailscaled.sock).
	SocketPath string
	// SocketPathFunc optionally returns the socket path dynamically from live Server config.
	SocketPathFunc func() string
	// EndpointURL overrides the HTTP base URL (primarily for TCP httptest mocks; defaults to http://local-tailscaled.sock over Unix socket).
	EndpointURL string
	// Timeout caps each WhoIs HTTP call (defaults to 5s).
	Timeout time.Duration
	// HostnamePrefix returns the configured HarnessSettings.Tailscale.HostnamePrefix dynamically.
	HostnamePrefix func() string
	// AllowedTags returns the admin-configured HarnessSettings.Tailscale.AllowedTags dynamically.
	AllowedTags func() []string
}

// LocalAPITailscaleVerifier calls the standard tailscaled LocalAPI `/localapi/v0/whois` endpoint
// using only Go stdlib (compatible with both Tailscale and Headscale).
type LocalAPITailscaleVerifier struct {
	endpointURL    string
	client         *http.Client
	timeout        time.Duration
	hostnamePrefix func() string
	allowedTags    func() []string
}

func NewLocalAPITailscaleVerifier(cfg LocalAPITailscaleConfig) *LocalAPITailscaleVerifier {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultTailscaleTimeout
	}

	endpointURL := strings.TrimRight(strings.TrimSpace(cfg.EndpointURL), "/")
	transport := &http.Transport{
		DisableKeepAlives:     true,
		ResponseHeaderTimeout: timeout,
	}

	if endpointURL == "" {
		endpointURL = defaultTailscaleLocalAPIURL
		staticSockPath := strings.TrimSpace(cfg.SocketPath)
		sockPathFn := cfg.SocketPathFunc
		dialer := &net.Dialer{Timeout: timeout}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			sockPath := ""
			if sockPathFn != nil {
				sockPath = strings.TrimSpace(sockPathFn())
			}
			if sockPath == "" {
				sockPath = staticSockPath
			}
			if sockPath == "" {
				sockPath = DefaultTailscaleSocketPath
			}
			return dialer.DialContext(ctx, "unix", sockPath)
		}
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return errors.New("redirects are forbidden for tailscale localapi")
		},
	}

	return &LocalAPITailscaleVerifier{
		endpointURL:    endpointURL,
		client:         client,
		timeout:        timeout,
		hostnamePrefix: cfg.HostnamePrefix,
		allowedTags:    cfg.AllowedTags,
	}
}

type tailscaleWhoIsResponse struct {
	Node *struct {
		StableID     string   `json:"StableID"`
		ID           int64    `json:"ID"`
		Name         string   `json:"Name"`
		ComputedName string   `json:"ComputedName"`
		Tags         []string `json:"Tags"`
	} `json:"Node"`
	UserProfile *struct {
		LoginName string `json:"LoginName"`
	} `json:"UserProfile"`
}

func (v *LocalAPITailscaleVerifier) VerifyPeer(ctx context.Context, remoteAddr string, env *model.AgentEnvironment) (*TailscalePeerIdentity, error) {
	addr := strings.TrimSpace(remoteAddr)
	if addr == "" {
		return nil, fmt.Errorf("%w: empty remote address", ErrTailscalePeerForbidden)
	}

	if ctx == nil {
		ctx = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(ctx, v.timeout)
	defer cancel()

	whoIsURL := v.endpointURL + "/localapi/v0/whois?addr=" + url.QueryEscape(addr)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, whoIsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: build request: %v", ErrTailscaleWhoIsUnavailable, err)
	}
	req.Header.Set("Sec-Tailscale", "localapi")

	resp, err := v.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrTailscaleWhoIsUnavailable, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, fmt.Errorf("%w: whois status %d", ErrTailscalePeerForbidden, resp.StatusCode)
	}
	if resp.StatusCode == http.StatusForbidden {
		// tailscaled returns 403 for LocalAPI client/host/permission errors (e.g. "invalid localapi request"
		// or "access denied"), NOT for peer identity mismatches (which return 404).
		return nil, fmt.Errorf("%w: tailscaled localapi rejected request with status 403", ErrTailscaleWhoIsUnavailable)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: unexpected whois status %d", ErrTailscaleWhoIsUnavailable, resp.StatusCode)
	}

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxTailscaleWhoIsBodyBytes))
	if err != nil {
		return nil, fmt.Errorf("%w: read whois body: %v", ErrTailscaleWhoIsUnavailable, err)
	}

	var parsed tailscaleWhoIsResponse
	if err := json.Unmarshal(rawBody, &parsed); err != nil {
		return nil, fmt.Errorf("%w: decode whois json: %v", ErrTailscaleWhoIsUnavailable, err)
	}
	if parsed.Node == nil {
		return nil, fmt.Errorf("%w: missing node in whois response", ErrTailscalePeerForbidden)
	}

	nodeName := strings.TrimSuffix(strings.TrimSpace(parsed.Node.Name), ".")
	computedName := strings.TrimSpace(parsed.Node.ComputedName)
	if computedName == "" && nodeName != "" {
		if dot := strings.IndexByte(nodeName, '.'); dot > 0 {
			computedName = nodeName[:dot]
		} else {
			computedName = nodeName
		}
	}
	if computedName == "" && nodeName == "" {
		return nil, fmt.Errorf("%w: empty node name in whois response", ErrTailscalePeerForbidden)
	}

	nodeID := strings.TrimSpace(parsed.Node.StableID)
	if nodeID == "" && parsed.Node.ID != 0 {
		nodeID = strconv.FormatInt(parsed.Node.ID, 10)
	}

	identity := &TailscalePeerIdentity{
		NodeID:       nodeID,
		NodeName:     nodeName,
		ComputedName: computedName,
		Tags:         append([]string(nil), parsed.Node.Tags...),
	}
	if parsed.UserProfile != nil {
		identity.LoginName = strings.TrimSpace(parsed.UserProfile.LoginName)
	}

	if err := v.checkPolicy(identity, env); err != nil {
		return nil, err
	}
	return identity, nil
}

func (v *LocalAPITailscaleVerifier) checkPolicy(identity *TailscalePeerIdentity, env *model.AgentEnvironment) error {
	var prefix string
	if v.hostnamePrefix != nil {
		prefix = strings.ToLower(strings.TrimSpace(v.hostnamePrefix()))
	}
	var adminTags []string
	if v.allowedTags != nil {
		for _, t := range v.allowedTags() {
			if trimmed := strings.TrimSpace(t); trimmed != "" {
				adminTags = append(adminTags, trimmed)
			}
		}
	}

	// Fail closed: require at least one non-empty admin-configured policy constraint
	// (HostnamePrefix or AllowedTags) so Tailscale verification can never become an open allow-all.
	if prefix == "" && len(adminTags) == 0 {
		return fmt.Errorf("%w: no admin tailscale hostname_prefix or allowed_tags configured", ErrTailscalePeerForbidden)
	}

	if prefix != "" {
		if !strings.HasPrefix(strings.ToLower(identity.ComputedName), prefix) &&
			!strings.HasPrefix(strings.ToLower(identity.NodeName), prefix) {
			return fmt.Errorf("%w: node %q does not match hostname prefix %q", ErrTailscalePeerForbidden, identity.ComputedName, prefix)
		}
	}

	if len(adminTags) > 0 {
		matchedTag := false
		for _, peerTag := range identity.Tags {
			if slices.Contains(adminTags, peerTag) {
				matchedTag = true
				break
			}
		}
		if !matchedTag {
			return fmt.Errorf("%w: peer tags do not intersect admin tailscale allowed_tags", ErrTailscalePeerForbidden)
		}
	}

	// User-editable env.Metadata can NEVER weaken or bypass the admin policy above.
	// Optional admin/provisioner-set tailscale_* metadata constraints may only further restrict the peer.
	if env == nil || len(env.Metadata) == 0 {
		return nil
	}
	trimmedMeta := strings.TrimSpace(string(env.Metadata))
	if trimmedMeta == "" || trimmedMeta == "null" || trimmedMeta == "{}" {
		return nil
	}

	// Use exact-key map lookups (never struct json.Unmarshal) so Unicode case-folding
	// keys such as "tailſcale_node_name" can NEVER override or bypass admin-set bindings.
	var rawMeta map[string]json.RawMessage
	if err := json.Unmarshal(env.Metadata, &rawMeta); err != nil {
		return fmt.Errorf("%w: invalid environment metadata json", ErrTailscalePeerForbidden)
	}

	if rawName, ok := rawMeta["tailscale_node_name"]; ok && len(rawName) > 0 && string(rawName) != "null" {
		var nodeName string
		if err := json.Unmarshal(rawName, &nodeName); err != nil {
			return fmt.Errorf("%w: invalid environment tailscale_node_name", ErrTailscalePeerForbidden)
		}
		if wantName := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(nodeName), ".")); wantName != "" {
			if strings.ToLower(identity.ComputedName) != wantName && strings.ToLower(identity.NodeName) != wantName {
				return fmt.Errorf("%w: node %q does not match environment tailscale_node_name %q", ErrTailscalePeerForbidden, identity.ComputedName, wantName)
			}
		}
	}

	if rawID, ok := rawMeta["tailscale_node_id"]; ok && len(rawID) > 0 && string(rawID) != "null" {
		var nodeID string
		if err := json.Unmarshal(rawID, &nodeID); err != nil {
			return fmt.Errorf("%w: invalid environment tailscale_node_id", ErrTailscalePeerForbidden)
		}
		if wantID := strings.TrimSpace(nodeID); wantID != "" {
			if identity.NodeID != wantID {
				return fmt.Errorf("%w: node id %q does not match environment tailscale_node_id %q", ErrTailscalePeerForbidden, identity.NodeID, wantID)
			}
		}
	}

	if rawTags, ok := rawMeta["tailscale_allowed_tags"]; ok && len(rawTags) > 0 && string(rawTags) != "null" {
		var allowedTags []string
		if err := json.Unmarshal(rawTags, &allowedTags); err != nil {
			return fmt.Errorf("%w: invalid environment tailscale_allowed_tags", ErrTailscalePeerForbidden)
		}
		if len(allowedTags) > 0 {
			matchedTag := false
			for _, peerTag := range identity.Tags {
				if slices.Contains(allowedTags, peerTag) {
					matchedTag = true
					break
				}
			}
			if !matchedTag {
				return fmt.Errorf("%w: peer tags do not intersect environment tailscale_allowed_tags", ErrTailscalePeerForbidden)
			}
		}
	}

	return nil
}
