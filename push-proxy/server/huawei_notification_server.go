// Copyright (c) 2015 Mattermost, Inc. All Rights Reserved.
// See License.txt for license information.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

const (
	pushNotifyHuawei     = "huawei"
	defaultHuaweiAuthURL = "https://oauth-login.cloud.huawei.com/oauth2/v3/token"
	defaultHuaweiAPIURL  = "https://push-api.cloud.huawei.com"

	// Huawei Push Kit REST API v1 result codes.
	// Reference: Huawei Push Kit Server-Side Result Codes documentation.
	huaweiCodeSuccess            = "80000000"
	huaweiCodePartialSuccess     = "80100000"
	huaweiCodeInvalidParam       = "80100001"
	huaweiCodeInvalidTokenCount  = "80100002"
	huaweiCodeInvalidMessage     = "80100003"
	huaweiCodeOAuthAuthError     = "80200001"
	huaweiCodeOAuthTokenExpired  = "80200003"
	huaweiCodeNoPermission       = "80300002"
	huaweiCodeQuotaExceeded      = "80300005"
	huaweiCodeAllTokensInvalid   = "80300007"
	huaweiCodeMessageTooLarge    = "80300008"
	huaweiCodeTooManyTokens      = "80300010"
	huaweiCodeHighPriorityDenied = "80300011"
	huaweiCodeFlowControl        = "80300012"
	huaweiCodeInternalError      = "81000001"

	huaweiMaxResponseBytes    = 1 << 20 // 1 MiB
	huaweiTokenRefreshMargin  = 5 * time.Minute
	huaweiOAuthRefreshTimeout = 30 * time.Second
)

type huaweiTokenRefresh struct {
	done  chan struct{}
	token string
	err   error
}

var errHuaweiRedirectDisallowed = errors.New("huawei push client redirects are not allowed")

type HuaweiNotificationServer struct {
	metrics            *metrics
	stats              *stats
	logger             *mlog.Logger
	HuaweiPushSettings HuaweiPushSettings
	httpClient         *http.Client
	httpTransport      http.RoundTripper
	sendTimeout        time.Duration
	retryTimeout       time.Duration
	authURL            string
	sendURL            string
	urgency            string
	category           string
	ttl                string
	now                func() time.Time

	tokenMu         sync.Mutex
	accessToken     string
	tokenExpiry     time.Time
	inFlightRefresh *huaweiTokenRefresh
}

type huaweiOAuthResponse struct {
	AccessToken string `json:"access_token"`
	ExpiresIn   int64  `json:"expires_in"`
	TokenType   string `json:"token_type"`
	Error       int    `json:"error,omitempty"`
	SubError    int    `json:"sub_error,omitempty"`
}

type huaweiSendRequest struct {
	ValidateOnly bool          `json:"validate_only"`
	Message      huaweiMessage `json:"message"`
}

type huaweiMessage struct {
	Data    string               `json:"data"`
	Token   []string             `json:"token"`
	Android *huaweiAndroidConfig `json:"android,omitempty"`
}

type huaweiAndroidConfig struct {
	Urgency  string `json:"urgency,omitempty"`
	Category string `json:"category,omitempty"`
	TTL      string `json:"ttl,omitempty"`
}

type huaweiSendResponse struct {
	Code      string `json:"code"`
	Msg       string `json:"msg"`
	RequestID string `json:"requestId"`
}

type huaweiPartialResult struct {
	Success       int      `json:"success"`
	Failure       int      `json:"failure"`
	IllegalTokens []string `json:"illegal_tokens"`
}

// huaweiAPIError intentionally omits raw upstream response bodies and resp.Msg
// (which can contain raw device tokens such as illegal_tokens on 80100000).
type huaweiAPIError struct {
	HTTPStatus int
	Code       string
	Summary    string
	RequestID  string
	Unreg      bool
	AuthError  bool
	Retryable  bool
	Reason     string
}

func (e *huaweiAPIError) Error() string {
	if e.Code != "" {
		if e.RequestID != "" {
			return fmt.Sprintf("huawei push error code=%s summary=%s request_id=%s", e.Code, e.Summary, e.RequestID)
		}
		return fmt.Sprintf("huawei push error code=%s summary=%s", e.Code, e.Summary)
	}
	return fmt.Sprintf("huawei push http error status=%d summary=%s", e.HTTPStatus, e.Summary)
}

func NewHuaweiNotificationServer(settings HuaweiPushSettings, logger *mlog.Logger, metrics *metrics, stats *stats, sendTimeoutSecs int, retryTimeoutSecs int) *HuaweiNotificationServer {
	return &HuaweiNotificationServer{
		HuaweiPushSettings: settings,
		metrics:            metrics,
		stats:              stats,
		logger:             logger,
		sendTimeout:        time.Duration(sendTimeoutSecs) * time.Second,
		retryTimeout:       time.Duration(retryTimeoutSecs) * time.Second,
		now:                time.Now,
	}
}

func (me *HuaweiNotificationServer) Initialize() error {
	me.logger.Info("Initializing Huawei notification server", mlog.String("target_type", me.HuaweiPushSettings.Type))

	if strings.TrimSpace(me.HuaweiPushSettings.Type) == "" {
		return errors.New("huawei push notifications not configured: missing Type")
	}
	clientID := strings.TrimSpace(me.HuaweiPushSettings.ClientID)
	if clientID == "" {
		return errors.New("huawei push notifications not configured: missing ClientID")
	}
	if strings.TrimSpace(me.HuaweiPushSettings.ClientSecret) == "" {
		return errors.New("huawei push notifications not configured: missing ClientSecret")
	}

	authURL := strings.TrimSpace(me.HuaweiPushSettings.AuthURL)
	if authURL == "" {
		authURL = defaultHuaweiAuthURL
	}
	if err := validateHuaweiHTTPSURL(authURL, "AuthURL"); err != nil {
		return err
	}

	apiURL := strings.TrimRight(strings.TrimSpace(me.HuaweiPushSettings.APIURL), "/")
	if apiURL == "" {
		apiURL = defaultHuaweiAPIURL
	}
	if err := validateHuaweiHTTPSURL(apiURL, "APIURL"); err != nil {
		return err
	}

	urgency := strings.ToUpper(strings.TrimSpace(me.HuaweiPushSettings.Urgency))
	if urgency != "" && urgency != "HIGH" && urgency != "NORMAL" {
		return fmt.Errorf("invalid Huawei Urgency %q: expected HIGH or NORMAL", me.HuaweiPushSettings.Urgency)
	}

	me.authURL = authURL
	// Huawei Push Kit REST API v1 requires the OAuth ClientID in the URL path
	// (/v1/{client_id}/messages:send), which may differ from AppID.
	me.sendURL = fmt.Sprintf("%s/v1/%s/messages:send", apiURL, url.PathEscape(clientID))
	me.urgency = urgency
	me.category = strings.TrimSpace(me.HuaweiPushSettings.Category)
	me.ttl = strings.TrimSpace(me.HuaweiPushSettings.TTL)

	if me.httpClient == nil {
		transport := me.httpTransport
		if transport == nil {
			transport = http.DefaultTransport.(*http.Transport).Clone()
		}
		me.httpClient = &http.Client{
			Transport:     transport,
			CheckRedirect: disallowHuaweiRedirects,
		}
	} else if me.httpClient.CheckRedirect == nil {
		me.httpClient.CheckRedirect = disallowHuaweiRedirects
	}
	if me.now == nil {
		me.now = time.Now
	}

	return nil
}

func validateHuaweiHTTPSURL(rawURL string, fieldName string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid Huawei %s: %w", fieldName, err)
	}
	if !u.IsAbs() || !strings.EqualFold(u.Scheme, "https") || u.Host == "" {
		return fmt.Errorf("invalid Huawei %s: must be an absolute https URL", fieldName)
	}
	if u.User != nil {
		return fmt.Errorf("invalid Huawei %s: URL userinfo is not allowed", fieldName)
	}
	return nil
}

func disallowHuaweiRedirects(_ *http.Request, _ []*http.Request) error {
	return errHuaweiRedirectDisallowed
}

// checkCredentialExpiry probes Huawei OAuth2 client credentials to surface
// revoked or misconfigured credentials at startup and periodically thereafter.
func (me *HuaweiNotificationServer) checkCredentialExpiry() {
	if me.httpClient == nil || me.authURL == "" {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), me.sendTimeout)
	defer cancel()

	_, err := me.getAccessToken(ctx, false)
	if err == nil {
		return
	}

	var hErr *huaweiAPIError
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &hErr) && hErr.Retryable) {
		me.logger.Warn(
			"Huawei credential check failed with transient error; could not verify OAuth client credentials",
			mlog.String("target_type", me.HuaweiPushSettings.Type),
			mlog.Err(err),
		)
		return
	}

	me.logger.Error(
		"Huawei OAuth credentials rejected; client ID or secret may be revoked, disabled, or invalid",
		mlog.String("target_type", me.HuaweiPushSettings.Type),
		mlog.Err(err),
	)
}

func (me *HuaweiNotificationServer) getAccessToken(ctx context.Context, forceRefresh bool) (string, error) {
	me.tokenMu.Lock()
	now := me.now()
	if !forceRefresh && me.accessToken != "" && now.Before(me.tokenExpiry) {
		token := me.accessToken
		me.tokenMu.Unlock()
		return token, nil
	}

	inflight := me.inFlightRefresh
	if inflight == nil {
		if err := ctx.Err(); err != nil {
			me.tokenMu.Unlock()
			return "", err
		}
		inflight = &huaweiTokenRefresh{done: make(chan struct{})}
		me.inFlightRefresh = inflight
		go func(call *huaweiTokenRefresh) {
			refreshTimeout := huaweiOAuthRefreshTimeout
			if me.retryTimeout > 0 {
				refreshTimeout = me.retryTimeout
			}
			refreshCtx, cancel := context.WithTimeout(context.Background(), refreshTimeout)
			defer cancel()
			token, expiry, err := me.fetchAccessToken(refreshCtx)

			me.tokenMu.Lock()
			if err == nil {
				me.accessToken = token
				me.tokenExpiry = expiry
			}
			if me.inFlightRefresh == call {
				me.inFlightRefresh = nil
			}
			call.token = token
			call.err = err
			close(call.done)
			me.tokenMu.Unlock()
		}(inflight)
	}
	me.tokenMu.Unlock()

	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-inflight.done:
		return inflight.token, inflight.err
	}
}

func (me *HuaweiNotificationServer) fetchAccessToken(ctx context.Context) (string, time.Time, error) {
	now := me.now()
	form := url.Values{}
	form.Set("grant_type", "client_credentials")
	form.Set("client_id", me.HuaweiPushSettings.ClientID)
	form.Set("client_secret", me.HuaweiPushSettings.ClientSecret)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, me.authURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", time.Time{}, &huaweiAPIError{
			Summary: "failed creating Huawei OAuth request",
			Reason:  tokenSourceError,
		}
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := me.httpClient.Do(req)
	if err != nil {
		if errors.Is(err, errHuaweiRedirectDisallowed) {
			return "", time.Time{}, &huaweiAPIError{
				Summary: "huawei oauth redirect rejected",
				Reason:  tokenSourceError,
			}
		}
		return "", time.Time{}, err
	}
	defer resp.Body.Close()

	// Classify HTTP statuses that do not need the response body BEFORE reading it
	// so truncated/errored bodies on 5xx/429 keep exact retry/quota semantics.
	if resp.StatusCode >= 500 {
		return "", time.Time{}, &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "huawei oauth service unavailable",
			Retryable:  true,
			Reason:     unavailable,
		}
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return "", time.Time{}, &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "huawei oauth rate limited",
			Reason:     quotaExceeded,
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, huaweiMaxResponseBytes))
	if err != nil {
		return "", time.Time{}, &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "failed reading Huawei OAuth response",
			Retryable:  true,
			Reason:     unavailable,
		}
	}

	var tokenResp huaweiOAuthResponse
	parseErr := json.Unmarshal(body, &tokenResp)
	if resp.StatusCode != http.StatusOK {
		summary := "huawei oauth authentication failed"
		if parseErr == nil && (tokenResp.Error != 0 || tokenResp.SubError != 0) {
			summary = fmt.Sprintf("huawei oauth authentication failed (error=%d sub_error=%d)", tokenResp.Error, tokenResp.SubError)
		}
		return "", time.Time{}, &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    summary,
			Reason:     tokenSourceError,
		}
	}

	if parseErr != nil || tokenResp.AccessToken == "" {
		return "", time.Time{}, &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "huawei oauth response missing access token",
			Reason:     tokenSourceError,
		}
	}

	ttl := time.Duration(tokenResp.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = time.Hour
	}
	margin := min(huaweiTokenRefreshMargin, ttl/10)
	return tokenResp.AccessToken, now.Add(ttl - margin), nil
}

func (me *HuaweiNotificationServer) invalidateAccessToken(token string) {
	me.tokenMu.Lock()
	defer me.tokenMu.Unlock()
	if me.accessToken == token {
		me.accessToken = ""
		me.tokenExpiry = time.Time{}
	}
}

func (me *HuaweiNotificationServer) buildSendRequest(msg *model.PushNotification) ([]byte, error) {
	dataMap := buildAndroidNotificationData(msg)
	dataJSON, err := json.Marshal(dataMap)
	if err != nil {
		return nil, fmt.Errorf("failed marshaling Huawei data payload: %w", err)
	}

	var androidCfg *huaweiAndroidConfig
	if me.urgency != "" || me.category != "" || me.ttl != "" {
		androidCfg = &huaweiAndroidConfig{
			Urgency:  me.urgency,
			Category: me.category,
			TTL:      me.ttl,
		}
	}

	reqBody := huaweiSendRequest{
		ValidateOnly: false,
		Message: huaweiMessage{
			Data:    string(dataJSON),
			Token:   []string{msg.DeviceId},
			Android: androidCfg,
		},
	}

	return json.Marshal(reqBody)
}

func (me *HuaweiNotificationServer) SendNotification(_ int, msg *model.PushNotification) PushResponse {
	pushType := msg.Type
	payload, err := me.buildSendRequest(msg)
	if err != nil {
		me.logger.Error(
			"Failed to build Huawei push payload",
			mlog.String("server_id", msg.ServerId),
			mlog.String("target_type", me.HuaweiPushSettings.Type),
			mlog.Err(err),
		)
		if me.metrics != nil {
			me.metrics.incrementNotificationTotal(pushNotifyHuawei, pushType, model.PushTransportStandard)
			me.metrics.incrementFailure(pushNotifyHuawei, pushType, model.PushTransportStandard, invalidArgument)
		}
		return NewErrorPushResponse(err.Error())
	}

	if me.metrics != nil {
		me.metrics.incrementNotificationTotal(pushNotifyHuawei, pushType, model.PushTransportStandard)
	}

	me.stats.incrementAndroidSend()
	me.logger.Debug(
		"Sending huawei push notification",
		mlog.String("target_type", me.HuaweiPushSettings.Type),
		mlog.String("push_type", msg.Type),
		mlog.String("ack_id", msg.AckId),
	)

	err = me.sendWithRetry(msg.DeviceId, payload)
	if err != nil {
		var hErr *huaweiAPIError
		if errors.As(err, &hErr) && hErr.Unreg {
			me.logger.Warn(
				"Huawei response failure sending remove code",
				mlog.String("server_id", msg.ServerId),
				mlog.String("device_id", redactToken(msg.DeviceId)),
				mlog.String("target_type", me.HuaweiPushSettings.Type),
				mlog.String("error_code", hErr.Code),
				mlog.Err(err),
			)
			if me.metrics != nil {
				me.metrics.incrementRemoval(pushNotifyHuawei, pushType, model.PushTransportStandard, unregistered)
			}
			return NewRemovePushResponse()
		}

		errorCode := "NONE"
		reason := "unknown transport error"
		if errors.As(err, &hErr) {
			if hErr.Code != "" {
				errorCode = hErr.Code
			}
			if hErr.Reason != "" {
				reason = hErr.Reason
			}
		}

		me.logger.Error(
			"Failed to send Huawei push",
			mlog.String("server_id", msg.ServerId),
			mlog.String("device_id", redactToken(msg.DeviceId)),
			mlog.String("target_type", me.HuaweiPushSettings.Type),
			mlog.String("error_code", errorCode),
			mlog.Err(err),
		)

		if me.metrics != nil {
			me.metrics.incrementFailure(pushNotifyHuawei, pushType, model.PushTransportStandard, reason)
		}
		return NewErrorPushResponse(err.Error())
	}

	if me.metrics != nil {
		if msg.AckId != "" {
			me.metrics.incrementSuccessWithAck(pushNotifyHuawei, pushType, model.PushTransportStandard)
		} else {
			me.metrics.incrementSuccess(pushNotifyHuawei, pushType, model.PushTransportStandard)
		}
	}
	return NewOkPushResponse()
}

func (me *HuaweiNotificationServer) sendWithRetry(deviceToken string, payload []byte) error {
	var err error
	waitTime := time.Second
	authRefreshed := false

	logger := me.logger.With(mlog.String("device_id", redactToken(deviceToken)))

	generalCtx, cancelGeneral := context.WithTimeout(context.Background(), me.sendTimeout)
	defer cancelGeneral()

	for retries := 0; retries < MAX_RETRIES; {
		start := time.Now()
		retryCtx, cancelRetry := context.WithTimeout(generalCtx, me.retryTimeout)
		var accessToken string
		accessToken, err = me.getAccessToken(retryCtx, false)
		if err != nil {
			cancelRetry()
			var hErr *huaweiAPIError
			if !errors.As(err, &hErr) && !isHuaweiRetryable(err) {
				err = &huaweiAPIError{
					Summary: "huawei oauth token acquisition failed",
					Reason:  tokenSourceError,
				}
			}
		} else {
			err = me.sendOnce(retryCtx, accessToken, deviceToken, payload)
			cancelRetry()
		}

		if me.metrics != nil {
			me.metrics.observerNotificationResponse(pushNotifyHuawei, time.Since(start).Seconds())
		}

		if err == nil {
			return nil
		}

		var hErr *huaweiAPIError
		if errors.As(err, &hErr) && hErr.AuthError && !authRefreshed {
			authRefreshed = true
			me.invalidateAccessToken(accessToken)
			logger.Warn("Huawei OAuth access token rejected or expired; refreshing once", mlog.String("error_code", hErr.Code))
			continue
		}

		if !isHuaweiRetryable(err) {
			return err
		}

		logger.Warn(
			"Failed to send huawei push",
			mlog.Int("retry", retries),
			mlog.Err(err),
		)

		retries++
		if retries >= MAX_RETRIES {
			logger.Warn("Max retries reached")
			break
		}

		select {
		case <-generalCtx.Done():
			if generalCtx.Err() != nil {
				logger.Info(
					"Not retrying because context error",
					mlog.Int("retry", retries-1),
					mlog.Err(generalCtx.Err()),
				)
			}
			return generalCtx.Err()
		case <-time.After(waitTime):
		}

		waitTime *= 2
	}

	return err
}

func (me *HuaweiNotificationServer) sendOnce(ctx context.Context, accessToken, deviceToken string, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, me.sendURL, bytes.NewReader(payload))
	if err != nil {
		return &huaweiAPIError{
			Summary: "failed creating Huawei push request",
			Reason:  invalidArgument,
		}
	}
	req.Header.Set("Content-Type", "application/json; charset=UTF-8")
	req.Header.Set("Authorization", "Bearer "+accessToken)

	resp, err := me.httpClient.Do(req)
	if err != nil {
		if errors.Is(err, errHuaweiRedirectDisallowed) {
			return &huaweiAPIError{
				Summary: "huawei push redirect rejected",
				Reason:  invalidArgument,
			}
		}
		return err
	}
	defer resp.Body.Close()

	// Classify HTTP statuses that do not depend on the response body BEFORE
	// reading it so a truncated/errored body on 401 still refreshes the OAuth
	// token and 429 stays non-retryable.
	if resp.StatusCode == http.StatusUnauthorized {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "unauthorized",
			AuthError:  true,
			Reason:     thirdPartyAuthError,
		}
	}

	if resp.StatusCode == http.StatusTooManyRequests {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "rate limited",
			Reason:     quotaExceeded,
		}
	}

	if resp.StatusCode >= 500 {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "upstream server unavailable",
			Retryable:  true,
			Reason:     unavailable,
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, huaweiMaxResponseBytes))
	if err != nil {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "failed reading Huawei push response",
			Retryable:  true,
			Reason:     unavailable,
		}
	}

	var sendResp huaweiSendResponse
	if err := json.Unmarshal(body, &sendResp); err != nil {
		if resp.StatusCode >= 400 {
			return &huaweiAPIError{
				HTTPStatus: resp.StatusCode,
				Summary:    "invalid push request",
				Reason:     invalidArgument,
			}
		}
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Summary:    "malformed push response",
			Reason:     internalError,
		}
	}

	return classifyHuaweiResult(resp.StatusCode, deviceToken, sendResp)
}

func classifyHuaweiResult(httpStatus int, deviceToken string, resp huaweiSendResponse) error {
	isHTTP2xx := httpStatus >= http.StatusOK && httpStatus < http.StatusMultipleChoices
	conflictingStatusError := func() error {
		reason := internalError
		if httpStatus >= 400 && httpStatus < 500 {
			reason = invalidArgument
		}
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "conflicting HTTP status and Huawei result code",
			RequestID:  resp.RequestID,
			Reason:     reason,
		}
	}

	switch resp.Code {
	case huaweiCodeSuccess:
		if !isHTTP2xx {
			return conflictingStatusError()
		}
		return nil
	case huaweiCodeAllTokensInvalid:
		if !isHTTP2xx {
			return conflictingStatusError()
		}
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "all tokens invalid",
			RequestID:  resp.RequestID,
			Unreg:      true,
			Reason:     unregistered,
		}
	case huaweiCodePartialSuccess:
		if !isHTTP2xx {
			return conflictingStatusError()
		}
		var partial huaweiPartialResult
		if err := json.Unmarshal([]byte(resp.Msg), &partial); err == nil {
			// Only signal REMOVE when Huawei explicitly identifies this exact token in illegal_tokens.
			if slices.Contains(partial.IllegalTokens, deviceToken) {
				return &huaweiAPIError{
					HTTPStatus: httpStatus,
					Code:       resp.Code,
					Summary:    "token reported in illegal_tokens",
					RequestID:  resp.RequestID,
					Unreg:      true,
					Reason:     unregistered,
				}
			}
			if partial.Success > 0 && partial.Failure == 0 {
				return nil
			}
		}
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "partial delivery failure without confirmed illegal token",
			RequestID:  resp.RequestID,
			Reason:     internalError,
		}
	case huaweiCodeOAuthAuthError, huaweiCodeOAuthTokenExpired:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "oauth token rejected or expired",
			RequestID:  resp.RequestID,
			AuthError:  true,
			Reason:     thirdPartyAuthError,
		}
	case huaweiCodeNoPermission:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "app lacks push permission",
			RequestID:  resp.RequestID,
			Reason:     thirdPartyAuthError,
		}
	case huaweiCodeHighPriorityDenied:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "high-priority delivery permission required",
			RequestID:  resp.RequestID,
			Reason:     thirdPartyAuthError,
		}
	case huaweiCodeQuotaExceeded, huaweiCodeFlowControl:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "quota or flow control exceeded",
			RequestID:  resp.RequestID,
			Reason:     quotaExceeded,
		}
	case huaweiCodeInvalidParam, huaweiCodeInvalidTokenCount, huaweiCodeInvalidMessage, huaweiCodeMessageTooLarge, huaweiCodeTooManyTokens:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "invalid push message or parameters",
			RequestID:  resp.RequestID,
			Reason:     invalidArgument,
		}
	case huaweiCodeInternalError:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "huawei push internal error",
			RequestID:  resp.RequestID,
			Retryable:  true,
			Reason:     internalError,
		}
	default:
		retryable := httpStatus >= 500
		reason := "unknown transport error"
		if httpStatus >= 500 {
			reason = unavailable
		}
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Summary:    "unexpected huawei push result code",
			RequestID:  resp.RequestID,
			Retryable:  retryable,
			Reason:     reason,
		}
	}
}

func isHuaweiRetryable(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var hErr *huaweiAPIError
	if errors.As(err, &hErr) {
		return hErr.Retryable
	}
	return false
}
