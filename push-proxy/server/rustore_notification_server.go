// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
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
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/kyokomi/emoji"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

const (
	pushNotifyRuStore            = "rustore"
	pushNotifyRuStoreReactNative = "rustore_rn"

	defaultRuStoreEndpoint = "https://vkpns.rustore.ru"

	ruStoreUnauthenticated  = "UNAUTHENTICATED"
	ruStorePermissionDenied = "PERMISSION_DENIED"
	ruStoreNotFound         = "NOT_FOUND"

	ruStoreMaxErrorBodyBytes = 16 * 1024
)

type RuStoreNotificationServer struct {
	RuStorePushSettings RuStorePushSettings
	metrics             *metrics
	stats               *stats
	logger              *mlog.Logger
	httpClient          *http.Client
	endpoint            string
	projectID           string
	serviceToken        string
	sendTimeout         time.Duration
	retryTimeout        time.Duration
}

type ruStoreSendRequest struct {
	Message ruStoreMessage `json:"message"`
}

type ruStoreMessage struct {
	Token string            `json:"token"`
	Data  map[string]string `json:"data"`
}

type ruStoreErrorDetail struct {
	Type      string `json:"@type,omitempty"`
	ErrorCode string `json:"errorCode,omitempty"`
}

type ruStoreErrorPayload struct {
	Code    int                  `json:"code"`
	Message string               `json:"message"`
	Status  string               `json:"status"`
	Details []ruStoreErrorDetail `json:"details"`
}

type ruStoreErrorEnvelope struct {
	Error   *ruStoreErrorPayload `json:"error"`
	Code    int                  `json:"code"`
	Message string               `json:"message"`
	Status  string               `json:"status"`
	Details []ruStoreErrorDetail `json:"details"`
}

type ruStoreAPIError struct {
	HTTPStatus int
	Code       int
	Status     string
	ErrorCode  string
	Message    string
}

func (e *ruStoreAPIError) Error() string {
	code := e.ErrorCode
	if code == "" {
		code = e.Status
	}
	if code != "" && e.Message != "" {
		return fmt.Sprintf("rustore push API error (http=%d status=%s): %s", e.HTTPStatus, code, e.Message)
	}
	if code != "" {
		return fmt.Sprintf("rustore push API error (http=%d status=%s)", e.HTTPStatus, code)
	}
	if e.Message != "" {
		return fmt.Sprintf("rustore push API error (http=%d): %s", e.HTTPStatus, e.Message)
	}
	return fmt.Sprintf("rustore push API error (http=%d)", e.HTTPStatus)
}

func NewRuStoreNotificationServer(
	settings RuStorePushSettings,
	logger *mlog.Logger,
	metrics *metrics,
	stats *stats,
	sendTimeoutSecs int,
	retryTimeoutSecs int,
) *RuStoreNotificationServer {
	return &RuStoreNotificationServer{
		RuStorePushSettings: settings,
		metrics:             metrics,
		stats:               stats,
		logger:              logger,
		sendTimeout:         time.Duration(sendTimeoutSecs) * time.Second,
		retryTimeout:        time.Duration(retryTimeoutSecs) * time.Second,
	}
}

func (me *RuStoreNotificationServer) Initialize() error {
	targetType := strings.TrimSpace(me.RuStorePushSettings.Type)
	me.logger.Info("Initializing RuStore notification server", mlog.String("target_type", targetType))

	if targetType == "" {
		return errors.New("rustore push notifications not configured: missing Type")
	}

	projectID := strings.TrimSpace(me.RuStorePushSettings.ProjectID)
	if projectID == "" {
		return errors.New("rustore push notifications not configured: missing ProjectId")
	}

	var token string
	if tokenFile := strings.TrimSpace(me.RuStorePushSettings.ServiceTokenFile); tokenFile != "" {
		raw, err := os.ReadFile(tokenFile)
		if err != nil {
			return fmt.Errorf("error reading rustore service token file: %w", err)
		}
		token = strings.TrimSpace(string(raw))
		if token == "" {
			return errors.New("rustore push notifications not configured: ServiceTokenFile is empty")
		}
	} else {
		token = strings.TrimSpace(me.RuStorePushSettings.ServiceToken)
		if token == "" {
			return errors.New("rustore push notifications not configured: missing ServiceToken or ServiceTokenFile")
		}
	}

	endpoint := strings.TrimSpace(me.RuStorePushSettings.Endpoint)
	if endpoint == "" {
		endpoint = defaultRuStoreEndpoint
	} else {
		parsed, err := url.Parse(endpoint)
		if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
			return fmt.Errorf("rustore push notifications invalid Endpoint: %q", endpoint)
		}
		endpoint = strings.TrimRight(endpoint, "/")
	}

	me.projectID = projectID
	me.serviceToken = token
	me.endpoint = endpoint
	if me.httpClient == nil {
		me.httpClient = &http.Client{}
	}

	return nil
}

func buildRuStoreDataPayload(msg *model.PushNotification) map[string]string {
	pushType := msg.Type
	data := map[string]string{
		"ack_id":         msg.AckId,
		"type":           pushType,
		"sub_type":       string(msg.SubType),
		"version":        msg.Version,
		"channel_id":     msg.ChannelId,
		"is_crt_enabled": strconv.FormatBool(msg.IsCRTEnabled),
		"server_id":      msg.ServerId,
		"category":       msg.Category,
	}

	if msg.Badge != -1 {
		data["badge"] = strconv.Itoa(msg.Badge)
	}

	if msg.RootId != "" {
		data["root_id"] = msg.RootId
	}

	if msg.Signature == "" {
		data["signature"] = "NO_SIGNATURE"
	} else {
		data["signature"] = msg.Signature
	}

	if msg.IsIdLoaded {
		data["post_id"] = msg.PostId
		data["message"] = msg.Message
		data["id_loaded"] = "true"
		data["sender_id"] = msg.SenderId
		data["sender_name"] = "Someone"
		data["team_id"] = msg.TeamId
	} else if pushType == model.PushTypeMessage || pushType == model.PushTypeSession {
		data["team_id"] = msg.TeamId
		data["sender_id"] = msg.SenderId
		data["sender_name"] = msg.SenderName
		data["message"] = emoji.Sprint(msg.Message)
		data["channel_name"] = msg.ChannelName
		data["post_id"] = msg.PostId
		data["override_username"] = msg.OverrideUsername
		data["override_icon_url"] = msg.OverrideIconURL
		data["from_webhook"] = msg.FromWebhook
	}

	return data
}

func (me *RuStoreNotificationServer) SendNotification(_ int, msg *model.PushNotification) PushResponse {
	pushType := msg.Type
	reqBody := ruStoreSendRequest{
		Message: ruStoreMessage{
			Token: msg.DeviceId,
			Data:  buildRuStoreDataPayload(msg),
		},
	}

	payload, err := json.Marshal(reqBody)
	if err != nil {
		me.logger.Error(
			"Failed to encode RuStore push payload",
			mlog.String("server_id", msg.ServerId),
			mlog.String("target_type", me.RuStorePushSettings.Type),
			mlog.Err(err),
		)
		if me.metrics != nil {
			me.metrics.incrementFailure(pushNotifyRuStore, pushType, model.PushTransportStandard, internalError)
		}
		return NewErrorPushResponse(err.Error())
	}

	if me.metrics != nil {
		me.metrics.incrementNotificationTotal(pushNotifyRuStore, pushType, model.PushTransportStandard)
	}

	me.stats.incrementAndroidSend()
	me.logger.Debug(
		"Sending RuStore push notification",
		mlog.String("target_type", me.RuStorePushSettings.Type),
		mlog.String("push_type", msg.Type),
		mlog.String("ack_id", msg.AckId),
	)

	err = me.sendNotificationWithRetry(payload, msg.DeviceId)
	if err != nil {
		if isRuStoreInvalidToken(err) {
			me.logger.Warn(
				"RuStore response failure sending remove code",
				mlog.String("server_id", msg.ServerId),
				mlog.String("device_id", redactToken(msg.DeviceId)),
				mlog.String("target_type", me.RuStorePushSettings.Type),
				mlog.Err(err),
			)
			if me.metrics != nil {
				me.metrics.incrementRemoval(pushNotifyRuStore, pushType, model.PushTransportStandard, unregistered)
			}
			return NewRemovePushResponse()
		}

		reason := ruStoreFailureReason(err)
		errorCode := ruStoreErrorCode(err)

		me.logger.Error(
			"Failed to send RuStore push",
			mlog.String("server_id", msg.ServerId),
			mlog.String("device_id", redactToken(msg.DeviceId)),
			mlog.Err(err),
			mlog.String("target_type", me.RuStorePushSettings.Type),
			mlog.String("error_code", errorCode),
		)
		if me.metrics != nil {
			me.metrics.incrementFailure(pushNotifyRuStore, pushType, model.PushTransportStandard, reason)
		}

		return NewErrorPushResponse(err.Error())
	}

	if me.metrics != nil {
		if msg.AckId != "" {
			me.metrics.incrementSuccessWithAck(pushNotifyRuStore, pushType, model.PushTransportStandard)
		} else {
			me.metrics.incrementSuccess(pushNotifyRuStore, pushType, model.PushTransportStandard)
		}
	}

	return NewOkPushResponse()
}

func (me *RuStoreNotificationServer) sendURL() string {
	return fmt.Sprintf("%s/v1/projects/%s/messages:send", me.endpoint, url.PathEscape(me.projectID))
}

func (me *RuStoreNotificationServer) sendOnce(ctx context.Context, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, me.sendURL(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+me.serviceToken)

	resp, err := me.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, ruStoreMaxErrorBodyBytes))
		return nil
	}

	body, _ := io.ReadAll(io.LimitReader(resp.Body, ruStoreMaxErrorBodyBytes))
	return parseRuStoreAPIError(resp.StatusCode, body)
}

func (me *RuStoreNotificationServer) sendNotificationWithRetry(payload []byte, deviceToken string) error {
	var err error
	waitTime := time.Second

	logger := me.logger.With(mlog.String("device_id", redactToken(deviceToken)))

	sendTimeout := me.sendTimeout
	if sendTimeout <= 0 {
		sendTimeout = 30 * time.Second
	}
	retryTimeout := me.retryTimeout
	if retryTimeout <= 0 || retryTimeout > sendTimeout {
		retryTimeout = sendTimeout
	}

	generalContext, cancelGeneralContext := context.WithTimeout(context.Background(), sendTimeout)
	defer cancelGeneralContext()

	for retries := 0; retries < MAX_RETRIES; retries++ {
		start := time.Now()

		retryContext, cancelRetryContext := context.WithTimeout(generalContext, retryTimeout)
		err = me.sendOnce(retryContext, payload)
		cancelRetryContext()

		if me.metrics != nil {
			me.metrics.observerNotificationResponse(pushNotifyRuStore, time.Since(start).Seconds())
		}

		if err == nil || !isRuStoreRetryable(err) {
			break
		}

		logger.Warn(
			"Failed to send RuStore push",
			mlog.Int("retry", retries),
			mlog.Err(err),
		)

		if retries == MAX_RETRIES-1 {
			logger.Warn("Max retries reached")
			break
		}

		select {
		case <-generalContext.Done():
			if generalContext.Err() != nil {
				logger.Info(
					"Not retrying because context error",
					mlog.Int("retry", retries),
					mlog.Err(generalContext.Err()),
				)
			}
			return generalContext.Err()
		case <-time.After(waitTime):
		}

		waitTime *= 2
	}

	return err
}

func parseRuStoreAPIError(statusCode int, body []byte) *ruStoreAPIError {
	apiErr := &ruStoreAPIError{
		HTTPStatus: statusCode,
	}

	var env ruStoreErrorEnvelope
	if len(body) > 0 && json.Unmarshal(body, &env) == nil {
		var p *ruStoreErrorPayload
		if env.Error != nil {
			p = env.Error
		} else if env.Status != "" || env.Message != "" || env.Code != 0 || len(env.Details) > 0 {
			p = &ruStoreErrorPayload{
				Code:    env.Code,
				Message: env.Message,
				Status:  env.Status,
				Details: env.Details,
			}
		}

		if p != nil {
			apiErr.Code = p.Code
			apiErr.Status = strings.ToUpper(strings.TrimSpace(p.Status))
			apiErr.Message = strings.TrimSpace(p.Message)
			for _, d := range p.Details {
				if ec := strings.ToUpper(strings.TrimSpace(d.ErrorCode)); ec != "" {
					apiErr.ErrorCode = ec
					break
				}
			}
		}
	}

	if apiErr.Message == "" && len(body) > 0 {
		apiErr.Message = strings.TrimSpace(string(body))
	}

	return apiErr
}

// isRuStoreInvalidToken reports whether the RuStore Push API rejected the user
// push token as unregistered/expired/mismatched so Mattermost can retire the
// stale device registration (matching FCM REMOVE semantics).
func isRuStoreInvalidToken(err error) bool {
	var apiErr *ruStoreAPIError
	if !errors.As(err, &apiErr) {
		return false
	}

	switch apiErr.ErrorCode {
	case unregistered, "SENDER_ID_MISMATCH":
		return true
	}

	if apiErr.Status == unregistered {
		return true
	}

	if apiErr.HTTPStatus == http.StatusNotFound || apiErr.Status == ruStoreNotFound || apiErr.ErrorCode == ruStoreNotFound {
		lowerMsg := strings.ToLower(apiErr.Message)
		if strings.Contains(lowerMsg, "project") && strings.Contains(lowerMsg, "not found") {
			return false
		}
		return true
	}

	return false
}

func isRuStoreRetryable(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	if errors.Is(err, context.Canceled) {
		return false
	}

	var apiErr *ruStoreAPIError
	if !errors.As(err, &apiErr) {
		// Transient network/transport failure.
		return true
	}

	if apiErr.HTTPStatus >= http.StatusInternalServerError {
		return true
	}

	switch apiErr.Status {
	case internalError, unavailable:
		return true
	}

	return false
}

func ruStoreErrorCode(err error) string {
	var apiErr *ruStoreAPIError
	if !errors.As(err, &apiErr) {
		return "NONE"
	}
	if apiErr.ErrorCode != "" {
		return apiErr.ErrorCode
	}
	if apiErr.Status != "" {
		return apiErr.Status
	}
	if apiErr.HTTPStatus != 0 {
		return strconv.Itoa(apiErr.HTTPStatus)
	}
	return "NONE"
}

func ruStoreFailureReason(err error) string {
	var apiErr *ruStoreAPIError
	if !errors.As(err, &apiErr) {
		return "unknown transport error"
	}

	switch {
	case apiErr.Status == invalidArgument || apiErr.HTTPStatus == http.StatusBadRequest:
		return invalidArgument
	case apiErr.Status == ruStoreUnauthenticated || apiErr.HTTPStatus == http.StatusUnauthorized:
		return ruStoreUnauthenticated
	case apiErr.Status == ruStorePermissionDenied || apiErr.HTTPStatus == http.StatusForbidden:
		return ruStorePermissionDenied
	case apiErr.Status == ruStoreNotFound || apiErr.HTTPStatus == http.StatusNotFound:
		return ruStoreNotFound
	case apiErr.Status == quotaExceeded || apiErr.Status == "RESOURCE_EXHAUSTED" || apiErr.Status == "TOO_MANY_REQUESTS" || apiErr.HTTPStatus == http.StatusTooManyRequests:
		return quotaExceeded
	case apiErr.Status == internalError || apiErr.HTTPStatus == http.StatusInternalServerError:
		return internalError
	case apiErr.Status == unavailable || apiErr.HTTPStatus == http.StatusBadGateway || apiErr.HTTPStatus == http.StatusServiceUnavailable || apiErr.HTTPStatus == http.StatusGatewayTimeout:
		return unavailable
	default:
		return "unknown transport error"
	}
}
