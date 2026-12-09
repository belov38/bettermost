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
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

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
	Error *ruStoreErrorPayload `json:"error"`
}

type ruStoreAPIError struct {
	HTTPStatus int
	Code       int
	Status     string
	ErrorCode  string
	// message is kept unexported and used solely for local classification;
	// it must never be returned in Error(), logs, or PushResponse because
	// upstream error text may echo raw device tokens or sensitive data.
	message    string
	Structured bool
}

var knownRuStoreErrorCodes = map[string]string{
	invalidArgument:          invalidArgument,
	ruStoreUnauthenticated:   ruStoreUnauthenticated,
	ruStorePermissionDenied:  ruStorePermissionDenied,
	ruStoreNotFound:          ruStoreNotFound,
	unregistered:             unregistered,
	"SENDER_ID_MISMATCH":     "SENDER_ID_MISMATCH",
	quotaExceeded:            quotaExceeded,
	"RESOURCE_EXHAUSTED":     "RESOURCE_EXHAUSTED",
	"TOO_MANY_REQUESTS":      "TOO_MANY_REQUESTS",
	internalError:            internalError,
	unavailable:              unavailable,
	"DEADLINE_EXCEEDED":      "DEADLINE_EXCEEDED",
	"FAILED_PRECONDITION":    "FAILED_PRECONDITION",
	"THIRD_PARTY_AUTH_ERROR": "THIRD_PARTY_AUTH_ERROR",
}

func normalizeRuStoreErrorCode(raw string) string {
	upper := strings.ToUpper(strings.TrimSpace(raw))
	if upper == "" {
		return ""
	}
	if known, ok := knownRuStoreErrorCodes[upper]; ok {
		return known
	}
	return "UNKNOWN"
}

func (e *ruStoreAPIError) normalizedCode() string {
	if !e.Structured {
		return "UNSTRUCTURED"
	}
	if e.ErrorCode != "" && e.ErrorCode != "UNKNOWN" {
		return e.ErrorCode
	}
	if e.Status != "" && e.Status != "UNKNOWN" {
		return e.Status
	}
	return "UNKNOWN"
}

func (e *ruStoreAPIError) Error() string {
	return fmt.Sprintf("rustore push API error (http=%d status=%s)", e.HTTPStatus, e.normalizedCode())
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
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return errors.New("rustore push notifications invalid Endpoint: must be an absolute https URL without userinfo, query, or fragment")
		}
		endpoint = strings.TrimRight(endpoint, "/")
	}

	me.projectID = projectID
	me.serviceToken = token
	me.endpoint = endpoint
	if me.httpClient == nil {
		me.httpClient = &http.Client{}
	} else {
		clientCopy := *me.httpClient
		me.httpClient = &clientCopy
	}
	// Never follow HTTP redirects so Authorization: Bearer <service_token> is
	// never forwarded to an unintended host or downgraded to GET.
	me.httpClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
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

func sanitizeRuStoreTransportError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("rustore push transport timeout: %w", context.DeadlineExceeded)
	}
	if errors.Is(err, context.Canceled) {
		return fmt.Errorf("rustore push transport canceled: %w", context.Canceled)
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return fmt.Errorf("rustore push transport timeout: %w", context.DeadlineExceeded)
	}
	return errors.New("rustore push transport error")
}

func (me *RuStoreNotificationServer) sendOnce(ctx context.Context, payload []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, me.sendURL(), bytes.NewReader(payload))
	if err != nil {
		return sanitizeRuStoreTransportError(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+me.serviceToken)

	resp, err := me.httpClient.Do(req)
	if err != nil {
		return sanitizeRuStoreTransportError(err)
	}
	defer resp.Body.Close()

	if resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, ruStoreMaxErrorBodyBytes))
		return nil
	}

	// Read up to limit+1 bytes so truncated/oversized error responses or read errors
	// are treated as unstructured FAIL and never trigger destructive token REMOVE.
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, ruStoreMaxErrorBodyBytes+1))
	if readErr != nil || len(body) > ruStoreMaxErrorBodyBytes {
		return &ruStoreAPIError{
			HTTPStatus: resp.StatusCode,
		}
	}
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

func isASCIIKey(key string) bool {
	for i := 0; i < len(key); i++ {
		if key[i] >= 0x80 {
			return false
		}
	}
	return true
}

// hasAmbiguousJSONObjectKeys scans a JSON document using json.NewDecoder.Token
// and returns true if any object contains non-ASCII key spellings (which
// encoding/json can Unicode-fold via EqualFold onto ASCII struct fields, e.g.
// long s U+017F -> 's'), duplicate keys (matched case-insensitively to match
// encoding/json), or invalid JSON structure. Rejecting non-ASCII or duplicate
// keys prevents ambiguous/malformed error envelopes from triggering destructive
// token REMOVE.
func hasAmbiguousJSONObjectKeys(body []byte) bool {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var checkValue func(firstToken json.Token) bool
	checkValue = func(tok json.Token) bool {
		delim, ok := tok.(json.Delim)
		if !ok {
			return false
		}
		switch delim {
		case '{':
			seen := make(map[string]struct{})
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return true
				}
				key, ok := keyTok.(string)
				if !ok {
					return true
				}
				// Documented RuStore error envelope keys are strictly ASCII;
				// rejecting non-ASCII keys also guarantees strings.ToLower
				// matches encoding/json's EqualFold canonicalization exactly.
				if !isASCIIKey(key) {
					return true
				}
				norm := strings.ToLower(key)
				if _, dup := seen[norm]; dup {
					return true
				}
				seen[norm] = struct{}{}
				valTok, err := dec.Token()
				if err != nil {
					return true
				}
				if checkValue(valTok) {
					return true
				}
			}
			endTok, err := dec.Token()
			return err != nil || endTok != json.Delim('}')
		case '[':
			for dec.More() {
				elemTok, err := dec.Token()
				if err != nil {
					return true
				}
				if checkValue(elemTok) {
					return true
				}
			}
			endTok, err := dec.Token()
			return err != nil || endTok != json.Delim(']')
		default:
			return true
		}
	}

	firstTok, err := dec.Token()
	if err != nil {
		return true
	}
	if checkValue(firstTok) {
		return true
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return true
	}
	return false
}

func parseRuStoreAPIError(statusCode int, body []byte) *ruStoreAPIError {
	apiErr := &ruStoreAPIError{
		HTTPStatus: statusCode,
	}

	var env ruStoreErrorEnvelope
	if len(body) > 0 {
		// Require valid raw UTF-8 before destructive error classification so
		// encoding/json's replacement-character coercion cannot turn malformed
		// bytes into a recognized token-removal signal.
		if !utf8.Valid(body) || hasAmbiguousJSONObjectKeys(body) {
			return apiErr
		}
		dec := json.NewDecoder(bytes.NewReader(body))
		if dec.Decode(&env) == nil && env.Error != nil {
			var trailing any
			if !errors.Is(dec.Decode(&trailing), io.EOF) {
				return apiErr
			}
			p := env.Error
			rawStatus := strings.TrimSpace(p.Status)
			var rawDetailErrorCode string
			var normalizedDetailErrorCode string
			for _, d := range p.Details {
				ec := strings.TrimSpace(d.ErrorCode)
				if ec == "" {
					continue
				}
				upper := strings.ToUpper(ec)
				if rawDetailErrorCode == "" {
					rawDetailErrorCode = ec
					normalizedDetailErrorCode = upper
				} else if upper != normalizedDetailErrorCode {
					// Contradictory non-empty detail error codes are ambiguous and
					// must never trigger destructive token removal.
					return apiErr
				}
			}

			// Per https://www.rustore.ru/help/en/sdk/push-notifications/send-push-notifications,
			// genuine RuStore Push API errors include an explicit numeric error.code
			// matching the HTTP status code alongside status/details. Missing or
			// mismatched error.code must not be treated as a valid vendor error.
			if p.Code != 0 && p.Code == statusCode && (rawStatus != "" || rawDetailErrorCode != "") {
				apiErr.Structured = true
				apiErr.Code = p.Code
				apiErr.Status = normalizeRuStoreErrorCode(rawStatus)
				apiErr.ErrorCode = normalizeRuStoreErrorCode(rawDetailErrorCode)
				apiErr.message = strings.TrimSpace(p.Message)
			}
		}
	}

	return apiErr
}

func isDocumentedRuStoreNotFoundTokenMessage(message string) bool {
	normalized := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(message)), ".")
	return normalized == "requested entity was not found"
}

func isDocumentedRuStoreMalformedTokenMessage(message string) bool {
	normalized := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(message)), ".")
	return normalized == "the registration token is not a valid fcm registration token"
}

// isRuStoreInvalidToken reports whether the RuStore Push API returned a
// positively-identified, documented token-specific error (expired/unregistered
// or explicitly malformed registration token) so Mattermost can retire the
// stale device registration. Unstructured or generic HTTP 404/400 responses
// (reverse proxies, missing error.code, wrong routes, generic payload errors)
// must never trigger REMOVE.
func isRuStoreInvalidToken(err error) bool {
	var apiErr *ruStoreAPIError
	if !errors.As(err, &apiErr) || !apiErr.Structured || apiErr.Code != apiErr.HTTPStatus {
		return false
	}

	if apiErr.HTTPStatus == http.StatusNotFound &&
		(apiErr.ErrorCode == unregistered || apiErr.Status == unregistered) {
		return true
	}

	if (apiErr.HTTPStatus == http.StatusForbidden || apiErr.HTTPStatus == http.StatusNotFound) &&
		apiErr.ErrorCode == "SENDER_ID_MISMATCH" {
		return true
	}

	if apiErr.HTTPStatus == http.StatusNotFound &&
		apiErr.Status == ruStoreNotFound &&
		(apiErr.ErrorCode == "" || apiErr.ErrorCode == ruStoreNotFound || apiErr.ErrorCode == unregistered) &&
		isDocumentedRuStoreNotFoundTokenMessage(apiErr.message) {
		return true
	}

	if apiErr.HTTPStatus == http.StatusBadRequest &&
		apiErr.Status == invalidArgument &&
		(apiErr.ErrorCode == "" || apiErr.ErrorCode == invalidArgument) &&
		isDocumentedRuStoreMalformedTokenMessage(apiErr.message) {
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
	return apiErr.normalizedCode()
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
