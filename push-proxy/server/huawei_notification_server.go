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

	huaweiMaxResponseBytes   = 1 << 20 // 1 MiB
	huaweiTokenRefreshMargin = 5 * time.Minute
)

type HuaweiNotificationServer struct {
	metrics            *metrics
	stats              *stats
	logger             *mlog.Logger
	HuaweiPushSettings HuaweiPushSettings
	httpClient         *http.Client
	sendTimeout        time.Duration
	retryTimeout       time.Duration
	authURL            string
	sendURL            string
	urgency            string
	category           string
	ttl                string
	now                func() time.Time

	tokenMu     sync.Mutex
	accessToken string
	tokenExpiry time.Time
}

type huaweiOAuthResponse struct {
	AccessToken      string `json:"access_token"`
	ExpiresIn        int64  `json:"expires_in"`
	TokenType        string `json:"token_type"`
	Error            int    `json:"error,omitempty"`
	SubError         int    `json:"sub_error,omitempty"`
	ErrorDescription string `json:"error_description,omitempty"`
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

type huaweiAPIError struct {
	HTTPStatus int
	Code       string
	Message    string
	RequestID  string
	Unreg      bool
	AuthError  bool
	Retryable  bool
	Reason     string
}

func (e *huaweiAPIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("huawei push error code=%s msg=%s", e.Code, e.Message)
	}
	return fmt.Sprintf("huawei push http error status=%d msg=%s", e.HTTPStatus, e.Message)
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
	if strings.TrimSpace(me.HuaweiPushSettings.ClientID) == "" {
		return errors.New("huawei push notifications not configured: missing ClientID")
	}
	if strings.TrimSpace(me.HuaweiPushSettings.ClientSecret) == "" {
		return errors.New("huawei push notifications not configured: missing ClientSecret")
	}

	appID := strings.TrimSpace(me.HuaweiPushSettings.AppID)
	if appID == "" {
		appID = strings.TrimSpace(me.HuaweiPushSettings.ClientID)
	}

	authURL := strings.TrimSpace(me.HuaweiPushSettings.AuthURL)
	if authURL == "" {
		authURL = defaultHuaweiAuthURL
	}
	if _, err := url.ParseRequestURI(authURL); err != nil {
		return fmt.Errorf("invalid Huawei AuthURL: %w", err)
	}

	apiURL := strings.TrimRight(strings.TrimSpace(me.HuaweiPushSettings.APIURL), "/")
	if apiURL == "" {
		apiURL = defaultHuaweiAPIURL
	}
	if _, err := url.ParseRequestURI(apiURL); err != nil {
		return fmt.Errorf("invalid Huawei APIURL: %w", err)
	}

	urgency := strings.ToUpper(strings.TrimSpace(me.HuaweiPushSettings.Urgency))
	if urgency != "" && urgency != "HIGH" && urgency != "NORMAL" {
		return fmt.Errorf("invalid Huawei Urgency %q: expected HIGH or NORMAL", me.HuaweiPushSettings.Urgency)
	}

	me.authURL = authURL
	me.sendURL = fmt.Sprintf("%s/v1/%s/messages:send", apiURL, url.PathEscape(appID))
	me.urgency = urgency
	me.category = strings.TrimSpace(me.HuaweiPushSettings.Category)
	me.ttl = strings.TrimSpace(me.HuaweiPushSettings.TTL)

	if me.httpClient == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		me.httpClient = &http.Client{Transport: transport}
	}
	if me.now == nil {
		me.now = time.Now
	}

	return nil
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

	if errors.Is(err, context.DeadlineExceeded) {
		me.logger.Warn(
			"Huawei credential check timed out; could not verify OAuth client credentials",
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
	defer me.tokenMu.Unlock()

	now := me.now()
	if !forceRefresh && me.accessToken != "" && now.Before(me.tokenExpiry) {
		return me.accessToken, nil
	}

	form := url.Values{}
	form.Set("grant_type", "client_credentials")
	form.Set("client_id", me.HuaweiPushSettings.ClientID)
	form.Set("client_secret", me.HuaweiPushSettings.ClientSecret)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, me.authURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", fmt.Errorf("failed creating Huawei OAuth request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := me.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("failed requesting Huawei OAuth token: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, huaweiMaxResponseBytes))
	if err != nil {
		return "", fmt.Errorf("failed reading Huawei OAuth response: %w", err)
	}

	var tokenResp huaweiOAuthResponse
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return "", fmt.Errorf("failed parsing Huawei OAuth response (status %d): %w", resp.StatusCode, err)
	}

	if resp.StatusCode != http.StatusOK || tokenResp.AccessToken == "" {
		desc := tokenResp.ErrorDescription
		if desc == "" {
			desc = http.StatusText(resp.StatusCode)
		}
		return "", fmt.Errorf("huawei oauth error status=%d code=%d sub_error=%d description=%s",
			resp.StatusCode, tokenResp.Error, tokenResp.SubError, desc)
	}

	ttl := time.Duration(tokenResp.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = time.Hour
	}
	margin := min(huaweiTokenRefreshMargin, ttl/10)
	me.accessToken = tokenResp.AccessToken
	me.tokenExpiry = now.Add(ttl - margin)
	return me.accessToken, nil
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
			if !isHuaweiRetryable(err) {
				return &huaweiAPIError{
					Message: err.Error(),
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
		return fmt.Errorf("failed creating Huawei push request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json; charset=UTF-8")
	req.Header.Set("Authorization", "Bearer "+accessToken)

	resp, err := me.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, huaweiMaxResponseBytes))
	if err != nil {
		return fmt.Errorf("failed reading Huawei push response: %w", err)
	}

	if resp.StatusCode == http.StatusUnauthorized {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Message:    strings.TrimSpace(string(body)),
			AuthError:  true,
			Reason:     thirdPartyAuthError,
		}
	}

	if resp.StatusCode == http.StatusTooManyRequests {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Message:    strings.TrimSpace(string(body)),
			Reason:     quotaExceeded,
		}
	}

	if resp.StatusCode >= 500 {
		return &huaweiAPIError{
			HTTPStatus: resp.StatusCode,
			Message:    strings.TrimSpace(string(body)),
			Retryable:  true,
			Reason:     unavailable,
		}
	}

	var sendResp huaweiSendResponse
	if err := json.Unmarshal(body, &sendResp); err != nil {
		if resp.StatusCode >= 400 {
			return &huaweiAPIError{
				HTTPStatus: resp.StatusCode,
				Message:    strings.TrimSpace(string(body)),
				Reason:     invalidArgument,
			}
		}
		return fmt.Errorf("failed parsing Huawei push response (status %d): %w", resp.StatusCode, err)
	}

	return classifyHuaweiResult(resp.StatusCode, deviceToken, sendResp)
}

func classifyHuaweiResult(httpStatus int, deviceToken string, resp huaweiSendResponse) error {
	switch resp.Code {
	case huaweiCodeSuccess:
		return nil
	case huaweiCodeAllTokensInvalid:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			Unreg:      true,
			Reason:     unregistered,
		}
	case huaweiCodePartialSuccess:
		var partial huaweiPartialResult
		if err := json.Unmarshal([]byte(resp.Msg), &partial); err == nil {
			if slices.Contains(partial.IllegalTokens, deviceToken) || (partial.Failure > 0 && partial.Success == 0) {
				return &huaweiAPIError{
					HTTPStatus: httpStatus,
					Code:       resp.Code,
					Message:    resp.Msg,
					RequestID:  resp.RequestID,
					Unreg:      true,
					Reason:     unregistered,
				}
			}
			if partial.Success > 0 {
				return nil
			}
		}
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			Reason:     internalError,
		}
	case huaweiCodeOAuthAuthError, huaweiCodeOAuthTokenExpired:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			AuthError:  true,
			Reason:     thirdPartyAuthError,
		}
	case huaweiCodeNoPermission, huaweiCodeHighPriorityDenied:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			Reason:     thirdPartyAuthError,
		}
	case huaweiCodeQuotaExceeded, huaweiCodeFlowControl:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			Reason:     quotaExceeded,
		}
	case huaweiCodeInvalidParam, huaweiCodeInvalidTokenCount, huaweiCodeInvalidMessage, huaweiCodeMessageTooLarge, huaweiCodeTooManyTokens:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
			RequestID:  resp.RequestID,
			Reason:     invalidArgument,
		}
	case huaweiCodeInternalError:
		return &huaweiAPIError{
			HTTPStatus: httpStatus,
			Code:       resp.Code,
			Message:    resp.Msg,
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
			Message:    resp.Msg,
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
