// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	sq "github.com/mattermost/squirrel"
	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	agentEnvironmentsTable    = "agentenvironments"
	agentProviderInstancesTbl = "agentproviderinstances"
	agentThreadsTable         = "agentthreads"
	agentRunsTable            = "agentruns"
	agentTurnItemsTable       = "agentturnitems"
	agentRuntimeRequestsTable = "agentruntimerequests"
	agentSchedulesTable       = "agentschedules"
	agentThreadDefaultPerPage = 60
	agentThreadMaxPerPage     = 200
)

var activeAgentRunStatuses = []string{
	string(model.AgentRunStatusQueued),
	string(model.AgentRunStatusProvisioningEnvironment),
	string(model.AgentRunStatusRunning),
	string(model.AgentRunStatusWaitingApproval),
	string(model.AgentRunStatusWaitingInput),
}

// executingAgentRunStatuses excludes queued runs so startup recovery interrupts
// only turns that were actually executing while preserving queued turns for reconnect.
var executingAgentRunStatuses = []string{
	string(model.AgentRunStatusProvisioningEnvironment),
	string(model.AgentRunStatusRunning),
	string(model.AgentRunStatusWaitingApproval),
	string(model.AgentRunStatusWaitingInput),
}

var terminalAgentRunStatuses = []string{
	string(model.AgentRunStatusCompleted),
	string(model.AgentRunStatusInterrupted),
	string(model.AgentRunStatusFailed),
}

var awakeAgentEnvStatuses = []string{
	string(model.AgentEnvStatusReady),
	string(model.AgentEnvStatusDegraded),
}

type SqlAgentHarnessStore struct {
	*SqlStore
}

func newSqlAgentHarnessStore(sqlStore *SqlStore) store.AgentHarnessStore {
	return &SqlAgentHarnessStore{SqlStore: sqlStore}
}

// --- Row mappings ---

type agentEnvironmentRow struct {
	Id                 string `db:"id"`
	OwnerUserId        string `db:"owneruserid"`
	Name               string `db:"name"`
	ProvisionerKind    string `db:"provisionerkind"`
	Status             string `db:"status"`
	K8sStatefulSetName string `db:"k8sstatefulsetname"`
	K8sSecretName      string `db:"k8ssecretname"`
	K8sPVCName         string `db:"k8spvcname"`
	AuthTokenHash      string `db:"authtokenhash"`
	WorkspaceRoot      string `db:"workspaceroot"`
	IdleSuspendMinutes int    `db:"idlesuspendminutes"`
	LastActivityAt     int64  `db:"lastactivityat"`
	LastHeartbeatAt    int64  `db:"lastheartbeatat"`
	ConnectedNodeId    string `db:"connectednodeid"`
	Metadata           []byte `db:"metadata"`
	CreateAt           int64  `db:"createat"`
	UpdateAt           int64  `db:"updateat"`
	DeleteAt           int64  `db:"deleteat"`
}

func (r *agentEnvironmentRow) toModel() *model.AgentEnvironment {
	meta := json.RawMessage(`{}`)
	if len(r.Metadata) > 0 {
		meta = append(json.RawMessage(nil), r.Metadata...)
	}
	return &model.AgentEnvironment{
		Id:                 r.Id,
		OwnerUserId:        r.OwnerUserId,
		Name:               r.Name,
		ProvisionerKind:    model.AgentProvisionerKind(r.ProvisionerKind),
		Status:             model.AgentEnvironmentStatus(r.Status),
		K8sStatefulSetName: r.K8sStatefulSetName,
		K8sSecretName:      r.K8sSecretName,
		K8sPVCName:         r.K8sPVCName,
		AuthTokenHash:      r.AuthTokenHash,
		WorkspaceRoot:      r.WorkspaceRoot,
		IdleSuspendMinutes: r.IdleSuspendMinutes,
		LastActivityAt:     r.LastActivityAt,
		LastHeartbeatAt:    r.LastHeartbeatAt,
		ConnectedNodeId:    r.ConnectedNodeId,
		Metadata:           meta,
		CreateAt:           r.CreateAt,
		UpdateAt:           r.UpdateAt,
		DeleteAt:           r.DeleteAt,
	}
}

type agentProviderInstanceRow struct {
	Id            string `db:"id"`
	EnvironmentId string `db:"environmentid"`
	DriverKind    string `db:"driverkind"`
	InstanceKey   string `db:"instancekey"`
	DisplayName   string `db:"displayname"`
	Enabled       bool   `db:"enabled"`
	Status        string `db:"status"`
	Version       string `db:"version"`
	AuthStatus    string `db:"authstatus"`
	Capabilities  []byte `db:"capabilities"`
	Models        []byte `db:"models"`
	UpdateAt      int64  `db:"updateat"`
}

func (r *agentProviderInstanceRow) toModel() (*model.AgentProviderInstance, error) {
	var caps model.ProviderCapabilities
	if len(r.Capabilities) > 0 {
		if err := json.Unmarshal(r.Capabilities, &caps); err != nil {
			return nil, errors.Wrap(err, "failed to unmarshal provider capabilities")
		}
	}
	models := []model.AgentProviderModel{}
	if len(r.Models) > 0 {
		if err := json.Unmarshal(r.Models, &models); err != nil {
			return nil, errors.Wrap(err, "failed to unmarshal provider models")
		}
	}
	return &model.AgentProviderInstance{
		Id:            r.Id,
		EnvironmentId: r.EnvironmentId,
		DriverKind:    model.AgentDriverKind(r.DriverKind),
		InstanceKey:   r.InstanceKey,
		DisplayName:   r.DisplayName,
		Enabled:       r.Enabled,
		Status:        r.Status,
		Version:       r.Version,
		AuthStatus:    model.AgentProviderAuthStatus(r.AuthStatus),
		Capabilities:  caps,
		Models:        models,
		UpdateAt:      r.UpdateAt,
	}, nil
}

type agentThreadRow struct {
	Id                 string `db:"id"`
	OwnerUserId        string `db:"owneruserid"`
	EnvironmentId      string `db:"environmentid"`
	ChannelId          string `db:"channelid"`
	RootPostId         string `db:"rootpostid"`
	BotUserId          string `db:"botuserid"`
	Title              string `db:"title"`
	TitleSource        string `db:"titlesource"`
	DriverKind         string `db:"driverkind"`
	ProviderInstanceId string `db:"providerinstanceid"`
	NativeThreadId     string `db:"nativethreadid"`
	Model              string `db:"model"`
	ReasoningEffort    string `db:"reasoningeffort"`
	RuntimeMode        string `db:"runtimemode"`
	InteractionMode    string `db:"interactionmode"`
	Cwd                string `db:"cwd"`
	TokenUsage         []byte `db:"tokenusage"`
	ArchivedAt         int64  `db:"archivedat"`
	CreateAt           int64  `db:"createat"`
	UpdateAt           int64  `db:"updateat"`
	DeleteAt           int64  `db:"deleteat"`
}

func (r *agentThreadRow) toModel() (*model.AgentThread, error) {
	var usage model.AgentTokenUsage
	if len(r.TokenUsage) > 0 {
		if err := json.Unmarshal(r.TokenUsage, &usage); err != nil {
			return nil, errors.Wrap(err, "failed to unmarshal thread token usage")
		}
	}
	return &model.AgentThread{
		Id:                 r.Id,
		OwnerUserId:        r.OwnerUserId,
		EnvironmentId:      r.EnvironmentId,
		ChannelId:          r.ChannelId,
		RootPostId:         r.RootPostId,
		BotUserId:          r.BotUserId,
		Title:              r.Title,
		TitleSource:        model.AgentTitleSource(r.TitleSource),
		DriverKind:         model.AgentDriverKind(r.DriverKind),
		ProviderInstanceId: r.ProviderInstanceId,
		NativeThreadId:     r.NativeThreadId,
		Model:              r.Model,
		ReasoningEffort:    r.ReasoningEffort,
		RuntimeMode:        model.AgentRuntimeMode(r.RuntimeMode),
		InteractionMode:    model.AgentInteractionMode(r.InteractionMode),
		Cwd:                r.Cwd,
		TokenUsage:         usage,
		ArchivedAt:         r.ArchivedAt,
		CreateAt:           r.CreateAt,
		UpdateAt:           r.UpdateAt,
		DeleteAt:           r.DeleteAt,
	}, nil
}

type agentRunRow struct {
	Id             string `db:"id"`
	AgentThreadId  string `db:"agentthreadid"`
	TriggerPostId  string `db:"triggerpostid"`
	ResponsePostId string `db:"responsepostid"`
	NativeTurnId   string `db:"nativeturnid"`
	DriverKind     string `db:"driverkind"`
	Model          string `db:"model"`
	Status         string `db:"status"`
	ErrorCode      string `db:"errorcode"`
	ErrorMessage   string `db:"errormessage"`
	Usage          []byte `db:"usage"`
	StartedAt      int64  `db:"startedat"`
	CompletedAt    int64  `db:"completedat"`
	CreateAt       int64  `db:"createat"`
}

func (r *agentRunRow) toModel() (*model.AgentRun, error) {
	var usage model.AgentTokenUsage
	if len(r.Usage) > 0 {
		if err := json.Unmarshal(r.Usage, &usage); err != nil {
			return nil, errors.Wrap(err, "failed to unmarshal run usage")
		}
	}
	errorCode, postRepairPending := model.DecodePostRepairReason(r.ErrorCode)
	rawRepairCode := ""
	if postRepairPending {
		rawRepairCode = r.ErrorCode
	}
	return &model.AgentRun{
		Id:                r.Id,
		AgentThreadId:     r.AgentThreadId,
		TriggerPostId:     r.TriggerPostId,
		ResponsePostId:    r.ResponsePostId,
		NativeTurnId:      r.NativeTurnId,
		DriverKind:        model.AgentDriverKind(r.DriverKind),
		Model:             r.Model,
		Status:            model.AgentRunStatus(r.Status),
		ErrorCode:         errorCode,
		ErrorMessage:      r.ErrorMessage,
		Usage:             usage,
		StartedAt:         r.StartedAt,
		CompletedAt:       r.CompletedAt,
		CreateAt:          r.CreateAt,
		PostRepairPending: postRepairPending,
		PostRepairRawCode: rawRepairCode,
	}, nil
}

type agentTurnItemRow struct {
	Id           string `db:"id"`
	RunId        string `db:"runid"`
	Ordinal      int    `db:"ordinal"`
	NativeItemId string `db:"nativeitemid"`
	Kind         string `db:"kind"`
	Status       string `db:"status"`
	Title        string `db:"title"`
	Payload      []byte `db:"payload"`
	CreateAt     int64  `db:"createat"`
	UpdateAt     int64  `db:"updateat"`
}

func (r *agentTurnItemRow) toModel() *model.AgentTurnItem {
	payload := json.RawMessage(`{}`)
	if len(r.Payload) > 0 {
		payload = append(json.RawMessage(nil), r.Payload...)
	}
	return &model.AgentTurnItem{
		Id:           r.Id,
		RunId:        r.RunId,
		Ordinal:      r.Ordinal,
		NativeItemId: r.NativeItemId,
		Kind:         model.AgentTurnItemKind(r.Kind),
		Status:       model.AgentTurnItemStatus(r.Status),
		Title:        r.Title,
		Payload:      payload,
		CreateAt:     r.CreateAt,
		UpdateAt:     r.UpdateAt,
	}
}

type agentRuntimeRequestRow struct {
	Id              string `db:"id"`
	RunId           string `db:"runid"`
	AgentThreadId   string `db:"agentthreadid"`
	NativeRequestId string `db:"nativerequestid"`
	Kind            string `db:"kind"`
	Status          string `db:"status"`
	Payload         []byte `db:"payload"`
	Response        []byte `db:"response"`
	CreateAt        int64  `db:"createat"`
	ResolvedAt      int64  `db:"resolvedat"`
}

const runtimeRequestDeliveryMetaKey = "__bm_delivery"

type runtimeRequestDeliveryMeta struct {
	State      string          `json:"state"`
	ClaimToken string          `json:"claim_token"`
	RawValue   json.RawMessage `json:"raw_value,omitempty"`
}

func wrapRuntimeRequestResponseWithDelivery(cleanResp json.RawMessage, state, claimToken string) (string, error) {
	clean := []byte(jsonBytesOrDefault(cleanResp, "{}"))
	meta := runtimeRequestDeliveryMeta{
		State:      state,
		ClaimToken: claimToken,
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(clean, &obj); err == nil && obj != nil {
		delete(obj, runtimeRequestDeliveryMetaKey)
		metaBytes, err := json.Marshal(meta)
		if err != nil {
			return "", err
		}
		obj[runtimeRequestDeliveryMetaKey] = metaBytes
		encoded, err := json.Marshal(obj)
		return string(encoded), err
	}
	meta.RawValue = json.RawMessage(clean)
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return "", err
	}
	encoded, err := json.Marshal(map[string]json.RawMessage{
		runtimeRequestDeliveryMetaKey: metaBytes,
	})
	return string(encoded), err
}

func extractRuntimeRequestDelivery(raw []byte) (clean json.RawMessage, state string, claimToken string) {
	if len(raw) == 0 {
		return json.RawMessage(`{}`), "", ""
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err == nil && obj != nil {
		if metaRaw, ok := obj[runtimeRequestDeliveryMetaKey]; ok {
			var meta runtimeRequestDeliveryMeta
			if json.Unmarshal(metaRaw, &meta) == nil {
				state = meta.State
				claimToken = meta.ClaimToken
				if len(meta.RawValue) > 0 {
					return append(json.RawMessage(nil), meta.RawValue...), state, claimToken
				}
			}
			delete(obj, runtimeRequestDeliveryMetaKey)
			if stripped, mErr := json.Marshal(obj); mErr == nil {
				return stripped, state, claimToken
			}
		}
	}
	return append(json.RawMessage(nil), raw...), "", ""
}

func (r *agentRuntimeRequestRow) toModel() *model.AgentRuntimeRequest {
	payload := json.RawMessage(`{}`)
	if len(r.Payload) > 0 {
		payload = append(json.RawMessage(nil), r.Payload...)
	}
	resp, deliveryState, claimToken := extractRuntimeRequestDelivery(r.Response)
	return &model.AgentRuntimeRequest{
		Id:                 r.Id,
		RunId:              r.RunId,
		AgentThreadId:      r.AgentThreadId,
		NativeRequestId:    r.NativeRequestId,
		Kind:               model.AgentRuntimeRequestKind(r.Kind),
		Status:             model.AgentRuntimeRequestStatus(r.Status),
		Payload:            payload,
		Response:           resp,
		CreateAt:           r.CreateAt,
		ResolvedAt:         r.ResolvedAt,
		DeliveryState:      deliveryState,
		DeliveryClaimToken: claimToken,
	}
}

func jsonBytesOrDefault(raw json.RawMessage, fallback string) string {
	if len(raw) == 0 {
		return fallback
	}
	return string(raw)
}

// --- Environments ---

func (s *SqlAgentHarnessStore) envSelectBuilder() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"owneruserid",
			"name",
			"provisionerkind",
			"status",
			"k8sstatefulsetname",
			"k8ssecretname",
			"k8spvcname",
			"authtokenhash",
			"workspaceroot",
			"idlesuspendminutes",
			"lastactivityat",
			"lastheartbeatat",
			"connectednodeid",
			"metadata",
			"createat",
			"updateat",
			"deleteat",
		).
		From(agentEnvironmentsTable)
}

func (s *SqlAgentHarnessStore) SaveEnvironment(rctx request.CTX, env *model.AgentEnvironment) (*model.AgentEnvironment, error) {
	env = env.Clone()
	env.PreSave()
	if err := env.IsValid(); err != nil {
		return nil, err
	}

	query := s.getQueryBuilder().
		Insert(agentEnvironmentsTable).
		Columns(
			"id",
			"owneruserid",
			"name",
			"provisionerkind",
			"status",
			"k8sstatefulsetname",
			"k8ssecretname",
			"k8spvcname",
			"authtokenhash",
			"workspaceroot",
			"idlesuspendminutes",
			"lastactivityat",
			"lastheartbeatat",
			"connectednodeid",
			"metadata",
			"createat",
			"updateat",
			"deleteat",
		).
		Values(
			env.Id,
			env.OwnerUserId,
			env.Name,
			string(env.ProvisionerKind),
			string(env.Status),
			env.K8sStatefulSetName,
			env.K8sSecretName,
			env.K8sPVCName,
			env.AuthTokenHash,
			env.WorkspaceRoot,
			env.IdleSuspendMinutes,
			env.LastActivityAt,
			env.LastHeartbeatAt,
			env.ConnectedNodeId,
			jsonBytesOrDefault(env.Metadata, "{}"),
			env.CreateAt,
			env.UpdateAt,
			env.DeleteAt,
		)

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		if IsUniqueConstraintError(err, []string{"idx_agentenvironments_owner_active", "idx_agentenvironments_authtokenhash"}) {
			return nil, store.NewErrConflict("AgentEnvironment", err, "owner_user_id="+env.OwnerUserId)
		}
		return nil, errors.Wrap(err, "failed to save AgentEnvironment")
	}

	return env, nil
}

func (s *SqlAgentHarnessStore) GetEnvironment(rctx request.CTX, id string) (*model.AgentEnvironment, error) {
	query := s.envSelectBuilder().Where(sq.Eq{"id": id, "deleteat": 0})
	var row agentEnvironmentRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilderCtx(rctx.Context(), &row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentEnvironment", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentEnvironment id=%s", id)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) GetEnvironmentByOwner(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	query := s.envSelectBuilder().Where(sq.Eq{"owneruserid": ownerUserID, "deleteat": 0})
	var row agentEnvironmentRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentEnvironment", "owner_user_id="+ownerUserID)
		}
		return nil, errors.Wrapf(err, "failed to get AgentEnvironment by owner=%s", ownerUserID)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) GetEnvironmentByTokenHash(rctx request.CTX, tokenHash string) (*model.AgentEnvironment, error) {
	if tokenHash == "" {
		return nil, store.NewErrNotFound("AgentEnvironment", "authtokenhash=")
	}
	query := s.envSelectBuilder().Where(sq.Eq{"authtokenhash": tokenHash, "deleteat": 0})
	var row agentEnvironmentRow
	// Always read from master so token rotations and soft-deletes take effect immediately for runner auth.
	if err := s.GetMaster().GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentEnvironment", "authtokenhash")
		}
		return nil, errors.Wrap(err, "failed to get AgentEnvironment by token hash")
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) UpdateEnvironment(rctx request.CTX, env *model.AgentEnvironment) (*model.AgentEnvironment, error) {
	env = env.Clone()
	env.PreUpdate()
	if err := env.IsValid(); err != nil {
		return nil, err
	}

	// Only update configuration fields; runtime state (status, connectednodeid,
	// lastheartbeatat, lastactivityat) and authtokenhash have dedicated mutators
	// so stale snapshots cannot clobber concurrent heartbeats or token rotations.
	metaJSON := jsonBytesOrDefault(env.Metadata, "{}")
	sqlStr, args, err := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		SetMap(map[string]any{
			"name":               env.Name,
			"provisionerkind":    string(env.ProvisionerKind),
			"k8sstatefulsetname": env.K8sStatefulSetName,
			"k8ssecretname":      env.K8sSecretName,
			"k8spvcname":         env.K8sPVCName,
			"workspaceroot":      env.WorkspaceRoot,
			"idlesuspendminutes": env.IdleSuspendMinutes,
			"metadata":           sq.Expr(`CASE WHEN COALESCE(metadata->>'providers_probed', 'false') = 'true' THEN (?::jsonb || '{"providers_probed":true}'::jsonb) ELSE ?::jsonb END`, metaJSON, metaJSON),
			"updateat":           sq.Expr("GREATEST(updateat + 1, ?)", env.UpdateAt),
		}).
		Where(sq.Eq{"id": env.Id, "deleteat": 0}).
		Suffix(`RETURNING id, owneruserid, name, provisionerkind, status,
			k8sstatefulsetname, k8ssecretname, k8spvcname, authtokenhash,
			workspaceroot, idlesuspendminutes, lastactivityat, lastheartbeatat,
			connectednodeid, metadata, createat, updateat, deleteat`).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build UpdateEnvironment sql")
	}

	var row agentEnvironmentRow
	if err := s.GetMaster().Get(&row, sqlStr, args...); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentEnvironment", env.Id)
		}
		return nil, errors.Wrapf(err, "failed to update AgentEnvironment id=%s", env.Id)
	}

	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) RotateEnvironmentTokenHash(rctx request.CTX, envID string, newTokenHash string, updateAt int64) error {
	if newTokenHash == "" || utf8.RuneCountInString(newTokenHash) > model.AgentEnvAuthTokenHashMaxRunes {
		return store.NewErrInvalidInput("AgentEnvironment", "AuthTokenHash", "")
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("authtokenhash", newTokenHash).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", updateAt)).
		Where(sq.Eq{"id": envID, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		if IsUniqueConstraintError(err, []string{"idx_agentenvironments_authtokenhash"}) {
			return store.NewErrConflict("AgentEnvironment", err, "id="+envID)
		}
		return errors.Wrapf(err, "failed to rotate AgentEnvironment token hash id=%s", envID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on RotateEnvironmentTokenHash")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentEnvironment", envID)
	}
	return nil
}

func (s *SqlAgentHarnessStore) UpdateEnvironmentStatus(rctx request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) error {
	_, err := s.UpdateEnvironmentStatusReturning(rctx, id, status, connectedNodeID, heartbeatAt)
	return err
}

func (s *SqlAgentHarnessStore) UpdateEnvironmentStatusReturning(rctx request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) (int64, error) {
	if !status.IsValid() {
		return 0, store.NewErrInvalidInput("AgentEnvironment", "Status", string(status))
	}
	if utf8.RuneCountInString(connectedNodeID) > model.AgentEnvConnectedNodeIdMaxRunes {
		return 0, store.NewErrInvalidInput("AgentEnvironment", "ConnectedNodeId", connectedNodeID)
	}

	now := model.GetMillis()
	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("status", string(status)).
		Set("connectednodeid", connectedNodeID).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", now)).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix("RETURNING updateat")
	if heartbeatAt > 0 {
		query = query.Set("lastheartbeatat", heartbeatAt)
	}

	var rev int64
	if err := s.GetMaster().GetBuilder(&rev, query); err != nil {
		if err == sql.ErrNoRows {
			return 0, store.NewErrNotFound("AgentEnvironment", id)
		}
		return 0, errors.Wrapf(err, "failed to update AgentEnvironment status id=%s", id)
	}
	return rev, nil
}

func (s *SqlAgentHarnessStore) UpdateEnvironmentWorkspaceRoot(rctx request.CTX, id string, workspaceRoot string, updateAt int64) error {
	trimmed := strings.TrimSpace(workspaceRoot)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > model.AgentEnvWorkspaceRootMaxRunes {
		return store.NewErrInvalidInput("AgentEnvironment", "WorkspaceRoot", workspaceRoot)
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("workspaceroot", trimmed).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", updateAt)).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to update AgentEnvironment workspace_root id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on AgentEnvironment workspace_root update")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentEnvironment", id)
	}
	return nil
}

func (s *SqlAgentHarnessStore) UpdateEnvironmentStatusIfNodeMatches(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	status model.AgentEnvironmentStatus,
	heartbeatAt int64,
) (bool, int64, error) {
	return s.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, envID, expectedNodeID, "", status, heartbeatAt)
}

func (s *SqlAgentHarnessStore) UpdateEnvironmentStatusIfNodeAndTokenMatch(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	expectedTokenHash string,
	status model.AgentEnvironmentStatus,
	heartbeatAt int64,
) (bool, int64, error) {
	if envID == "" || expectedNodeID == "" {
		return false, 0, nil
	}
	if !status.IsValid() {
		return false, 0, store.NewErrInvalidInput("AgentEnvironment", "Status", string(status))
	}

	now := model.GetMillis()
	where := sq.Eq{
		"id":              envID,
		"deleteat":        0,
		"connectednodeid": expectedNodeID,
	}
	if expectedTokenHash != "" {
		where["authtokenhash"] = expectedTokenHash
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("status", string(status)).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", now)).
		Where(where).
		Suffix("RETURNING updateat")
	if heartbeatAt > 0 {
		query = query.Set("lastheartbeatat", heartbeatAt)
	}

	var rev int64
	if err := s.GetMaster().GetBuilder(&rev, query); err != nil {
		if err == sql.ErrNoRows {
			return false, 0, nil
		}
		return false, 0, errors.Wrapf(err, "failed to update AgentEnvironment status for env=%s node=%s", envID, expectedNodeID)
	}
	return true, rev, nil
}

func (s *SqlAgentHarnessStore) ClearEnvironmentConnectedNodeIfMatches(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	nextStatus model.AgentEnvironmentStatus,
	updateAt int64,
) (bool, error) {
	if envID == "" || expectedNodeID == "" {
		return false, nil
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("connectednodeid", "").
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", updateAt)).
		Where(sq.Eq{
			"id":              envID,
			"deleteat":        0,
			"connectednodeid": expectedNodeID,
		})
	if nextStatus != "" {
		if !nextStatus.IsValid() {
			return false, store.NewErrInvalidInput("AgentEnvironment", "Status", string(nextStatus))
		}
		query = query.Set("status", string(nextStatus))
	}

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to clear connectednodeid for env=%s node=%s", envID, expectedNodeID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on ClearEnvironmentConnectedNodeIfMatches")
	}
	return n > 0, nil
}

func (s *SqlAgentHarnessStore) TouchEnvironmentActivity(rctx request.CTX, id string, at int64) error {
	_, err := s.TouchEnvironmentActivityReturning(rctx, id, at)
	return err
}

func (s *SqlAgentHarnessStore) TouchEnvironmentActivityReturning(rctx request.CTX, id string, at int64) (int64, error) {
	if at <= 0 {
		at = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("lastactivityat", sq.Expr("GREATEST(lastactivityat, ?)", at)).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", at)).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix("RETURNING updateat")

	var rev int64
	if err := s.GetMaster().GetBuilder(&rev, query); err != nil {
		if err == sql.ErrNoRows {
			return 0, store.NewErrNotFound("AgentEnvironment", id)
		}
		return 0, errors.Wrapf(err, "failed to touch AgentEnvironment activity id=%s", id)
	}
	return rev, nil
}

// TouchReadyEnvironmentActivity atomically touches LastActivityAt and advances UpdateAt
// strictly monotonically ONLY when the environment is still status='ready' and undeleted,
// returning the authoritative (status, lastactivityat, updateat) from that single UPDATE ... RETURNING
// row version so a concurrent suspend can never cause a wake fast-path caller to return stale ready/rev (Major #3).
func (s *SqlAgentHarnessStore) TouchReadyEnvironmentActivity(rctx request.CTX, id string, at int64) (model.AgentEnvironmentStatus, int64, int64, bool, error) {
	if at <= 0 {
		at = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("lastactivityat", sq.Expr("GREATEST(lastactivityat, ?)", at)).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", at)).
		Where(sq.Eq{
			"id":       id,
			"deleteat": 0,
			"status":   string(model.AgentEnvStatusReady),
		}).
		Suffix("RETURNING status, lastactivityat, updateat")

	var row struct {
		Status         string `db:"status"`
		LastActivityAt int64  `db:"lastactivityat"`
		UpdateAt       int64  `db:"updateat"`
	}
	if err := s.GetMaster().GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return "", 0, 0, false, nil
		}
		return "", 0, 0, false, errors.Wrapf(err, "failed to touch ready AgentEnvironment activity id=%s", id)
	}
	return model.AgentEnvironmentStatus(row.Status), row.LastActivityAt, row.UpdateAt, true, nil
}

func (s *SqlAgentHarnessStore) ListIdleEnvironments(rctx request.CTX, nowMillis int64) ([]*model.AgentEnvironment, error) {
	activeRunSubSQL, activeRunSubArgs, err := s.getSubQueryBuilder().
		Select("1").
		From(agentRunsTable + " r").
		Join(agentThreadsTable + " t ON t.id = r.agentthreadid").
		Where("t.environmentid = " + agentEnvironmentsTable + ".id").
		Where(sq.Eq{"r.status": activeAgentRunStatuses}).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build active run subquery for ListIdleEnvironments")
	}

	query := s.envSelectBuilder().
		Where(sq.Eq{
			"deleteat": 0,
			"status":   awakeAgentEnvStatuses,
		}).
		Where(sq.Gt{"idlesuspendminutes": 0}).
		Where(sq.Expr("COALESCE(NULLIF(lastactivityat, 0), createat) <= ? - (idlesuspendminutes::bigint * 60000)", nowMillis)).
		Where(sq.Expr("NOT EXISTS ("+activeRunSubSQL+")", activeRunSubArgs...)).
		OrderBy("lastactivityat ASC", "id ASC")

	// Read from master so freshly started runs and recent activity touches are immediately visible to the idle reaper.
	var rows []agentEnvironmentRow
	if err := s.GetMaster().SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrap(err, "failed to list idle AgentEnvironments")
	}

	envs := make([]*model.AgentEnvironment, 0, len(rows))
	for i := range rows {
		envs = append(envs, rows[i].toModel())
	}
	return envs, nil
}

func (s *SqlAgentHarnessStore) ClaimIdleEnvironmentForSuspend(rctx request.CTX, envID string, expectedLastActivityAt int64, nowMillis int64) (bool, error) {
	claimed, _, err := s.ClaimIdleEnvironmentForSuspendReturning(rctx, envID, expectedLastActivityAt, nowMillis)
	return claimed, err
}

func (s *SqlAgentHarnessStore) ClaimIdleEnvironmentForSuspendReturning(rctx request.CTX, envID string, expectedLastActivityAt int64, nowMillis int64) (bool, int64, error) {
	if envID == "" {
		return false, 0, nil
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}

	// Execute inside an explicit transaction taking FOR UPDATE on the environment row FIRST so
	// we wait for any concurrent SaveRun's FOR SHARE lock to commit, and then evaluate the active
	// runs COUNT with a fresh statement snapshot (avoiding Postgres READ COMMITTED UPDATE snapshot race).
	tx, err := s.GetMaster().Begin()
	if err != nil {
		return false, 0, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	var envRow struct {
		Status             string `db:"status"`
		IdleSuspendMinutes int    `db:"idlesuspendminutes"`
		LastActivityAt     int64  `db:"lastactivityat"`
		CreateAt           int64  `db:"createat"`
	}
	lockQuery := s.getQueryBuilder().
		Select("status", "idlesuspendminutes", "lastactivityat", "createat").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&envRow, lockQuery); err != nil {
		if err == sql.ErrNoRows {
			err = nil
			return false, 0, nil
		}
		return false, 0, errors.Wrapf(err, "failed to lock AgentEnvironment for idle suspend id=%s", envID)
	}

	isAwake := false
	for _, st := range awakeAgentEnvStatuses {
		if envRow.Status == st {
			isAwake = true
			break
		}
	}
	if !isAwake || envRow.IdleSuspendMinutes <= 0 || envRow.LastActivityAt != expectedLastActivityAt {
		return false, 0, nil
	}
	refActivity := envRow.LastActivityAt
	if refActivity == 0 {
		refActivity = envRow.CreateAt
	}
	if refActivity > nowMillis-int64(envRow.IdleSuspendMinutes)*60000 {
		return false, 0, nil
	}

	// Fresh statement snapshot AFTER acquiring FOR UPDATE sees every SaveRun committed before or during lock wait.
	var activeCount int64
	activeQuery := s.getQueryBuilder().
		Select("COUNT(*)").
		From(agentRunsTable + " r").
		Join(agentThreadsTable + " t ON t.id = r.agentthreadid").
		Where(sq.Eq{
			"t.environmentid": envID,
			"r.status":        activeAgentRunStatuses,
		})
	if err = tx.GetBuilder(&activeCount, activeQuery); err != nil {
		return false, 0, errors.Wrapf(err, "failed to count active runs during idle suspend claim id=%s", envID)
	}
	if activeCount > 0 {
		return false, 0, nil
	}

	var statusRev int64
	updateQuery := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		SetMap(map[string]any{
			"status":          string(model.AgentEnvStatusSuspended),
			"connectednodeid": "",
			"updateat":        sq.Expr("GREATEST(updateat + 1, ?)", nowMillis),
		}).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("RETURNING updateat")
	if err = tx.GetBuilder(&statusRev, updateQuery); err != nil {
		return false, 0, errors.Wrapf(err, "failed to claim idle AgentEnvironment for suspend id=%s", envID)
	}
	if err = tx.Commit(); err != nil {
		return false, 0, errors.Wrap(err, "commit_transaction")
	}
	return true, statusRev, nil
}

// ListEnvironmentsByNode lists every live environment owned by nodeID, without any heartbeat
// fence. staleBeforeMillis is intentionally ignored: the caller recovers its own rows left by a
// previous process with the same node ID unconditionally. Cross-node recovery must use the
// heartbeat-fenced ListStaleOwnedEnvironments + ReclaimStaleEnvironment instead.
func (s *SqlAgentHarnessStore) ListEnvironmentsByNode(rctx request.CTX, nodeID string, _ int64) ([]*model.AgentEnvironment, error) {
	if nodeID == "" {
		return []*model.AgentEnvironment{}, nil
	}
	query := s.envSelectBuilder().
		Where(sq.Eq{
			"deleteat":        0,
			"connectednodeid": nodeID,
		}).
		OrderBy("id ASC")

	var rows []agentEnvironmentRow
	if err := s.GetMaster().SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentEnvironments for node=%s", nodeID)
	}

	envs := make([]*model.AgentEnvironment, 0, len(rows))
	for i := range rows {
		envs = append(envs, rows[i].toModel())
	}
	return envs, nil
}

// agentStaleOwnerDefaultListLimit bounds ListStaleOwnedEnvironments when the caller passes no limit.
const agentStaleOwnerDefaultListLimit = 100

// agentEnvStaleOwnerExpr is the staleness predicate for owned environments. updateat is included
// because pods running an older binary claim ownership without stamping lastheartbeatat; the claim
// still bumps updateat, so a just-claimed row is never considered stale.
const agentEnvStaleOwnerExpr = "GREATEST(lastheartbeatat, updateat) < ?"

// ListStaleOwnedEnvironments lists live environments owned by a node other than excludeNodeID
// whose owner has not heartbeated (or claimed) since staleBeforeMillis. An empty excludeNodeID
// excludes no extra node. Results are ordered by id and bounded by limit (default 100).
func (s *SqlAgentHarnessStore) ListStaleOwnedEnvironments(rctx request.CTX, excludeNodeID string, staleBeforeMillis int64, limit int) ([]*model.AgentEnvironment, error) {
	if limit <= 0 {
		limit = agentStaleOwnerDefaultListLimit
	}
	query := s.envSelectBuilder().
		Where(sq.Eq{"deleteat": 0}).
		Where(sq.NotEq{"connectednodeid": ""}).
		Where(sq.Expr(agentEnvStaleOwnerExpr, staleBeforeMillis)).
		OrderBy("id ASC").
		Limit(uint64(limit))
	if excludeNodeID != "" {
		query = query.Where(sq.NotEq{"connectednodeid": excludeNodeID})
	}

	// Read from master: a stale replica could list rows another pod has just claimed.
	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	var rows []agentEnvironmentRow
	if err := s.GetMaster().SelectBuilderCtx(ctx, &rows, query); err != nil {
		return nil, errors.Wrap(err, "failed to list stale-owned AgentEnvironments")
	}

	envs := make([]*model.AgentEnvironment, 0, len(rows))
	for i := range rows {
		envs = append(envs, rows[i].toModel())
	}
	return envs, nil
}

// staleOwnerLockQuery is ReclaimStaleEnvironment's fenced row lock: it locks envID FOR UPDATE only
// while it is live, owned by staleNodeID and stale since staleBeforeMillis. A concurrent claim
// UPDATE on the row blocks on this lock, and this lock blocks behind an uncommitted claim.
func (s *SqlAgentHarnessStore) staleOwnerLockQuery(envID, staleNodeID string, staleBeforeMillis int64) sq.SelectBuilder {
	return s.getQueryBuilder().
		Select("id").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID, "deleteat": 0, "connectednodeid": staleNodeID}).
		Where(sq.Expr(agentEnvStaleOwnerExpr, staleBeforeMillis)).
		Suffix("FOR UPDATE")
}

// ReclaimStaleEnvironment recovers envID from staleNodeID in one transaction. It first locks the
// row FOR UPDATE re-checking the full fence (live, owned by staleNodeID, stale since
// staleBeforeMillis); if that finds nothing it reclaims nothing. Otherwise it interrupts the
// executing runs (queued runs are kept), expires pending requests and invalidates every
// provider-auth attempt of staleNodeID on the environment, then clears ownership and marks the
// environment degraded. A concurrent claim UPDATE by another node blocks on the row lock until
// the commit, so work created by the new owner is never touched.
func (s *SqlAgentHarnessStore) ReclaimStaleEnvironment(
	rctx request.CTX,
	envID string,
	staleNodeID string,
	staleBeforeMillis int64,
	nowMillis int64,
	errorCode string,
	errorMessage string,
) (_ *model.AgentEnvironmentReclaimResult, err error) {
	result := &model.AgentEnvironmentReclaimResult{}
	if envID == "" || staleNodeID == "" {
		return result, nil
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return nil, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	var lockedID string
	if err = tx.GetBuilder(&lockedID, s.staleOwnerLockQuery(envID, staleNodeID, staleBeforeMillis)); err != nil {
		if err != sql.ErrNoRows {
			return nil, errors.Wrapf(err, "failed to lock stale-owned AgentEnvironment id=%s node=%s", envID, staleNodeID)
		}
		if err = tx.Commit(); err != nil {
			return nil, errors.Wrap(err, "commit_transaction")
		}
		return result, nil
	}

	if result.InterruptedRuns, err = s.interruptRunsForNodeT(tx, envID, staleNodeID, executingAgentRunStatuses, errorCode, errorMessage, nowMillis); err != nil {
		return nil, err
	}
	if result.ExpiredRequests, err = s.expirePendingRequestsForNodeT(tx, envID, staleNodeID, nowMillis); err != nil {
		return nil, err
	}
	if result.InvalidatedAuthAttempts, err = s.invalidateProviderAuthAttemptsForEnvT(tx, envID, staleNodeID, 0, 0, nowMillis); err != nil {
		return nil, err
	}

	var statusRev int64
	clearQuery := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		SetMap(map[string]any{
			"connectednodeid": "",
			"status":          string(model.AgentEnvStatusDegraded),
			"updateat":        sq.Expr("GREATEST(updateat + 1, ?)", nowMillis),
		}).
		Where(sq.Eq{"id": envID, "connectednodeid": staleNodeID}).
		Suffix("RETURNING updateat")
	if err = tx.GetBuilder(&statusRev, clearQuery); err != nil {
		return nil, errors.Wrapf(err, "failed to clear stale owner of AgentEnvironment id=%s node=%s", envID, staleNodeID)
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	result.Reclaimed = true
	result.StatusRevision = statusRev
	return result, nil
}

func (s *SqlAgentHarnessStore) DeleteEnvironment(rctx request.CTX, id string, deleteAt int64) error {
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("deleteat", deleteAt).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", deleteAt)).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to delete AgentEnvironment id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on DeleteEnvironment")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentEnvironment", id)
	}
	return nil
}

// --- ProviderInstances ---

func (s *SqlAgentHarnessStore) UpsertProviderInstancesForEnv(rctx request.CTX, envID string, instances []*model.AgentProviderInstance) error {
	_, err := s.UpsertProviderInstancesForEnvReturning(rctx, envID, instances)
	return err
}

func (s *SqlAgentHarnessStore) UpsertProviderInstancesForEnvReturning(rctx request.CTX, envID string, instances []*model.AgentProviderInstance) (*model.AgentEnvironment, error) {
	// Validate the entire batch upfront before opening a transaction so invalid or nil entries fail atomically.
	prepared := make([]*model.AgentProviderInstance, 0, len(instances))
	for _, rawInst := range instances {
		if rawInst == nil {
			return nil, store.NewErrInvalidInput("AgentProviderInstance", "instance", "nil")
		}
		inst := rawInst.Clone()
		inst.EnvironmentId = envID
		inst.PreSave()
		if appErr := inst.IsValid(); appErr != nil {
			return nil, appErr
		}
		prepared = append(prepared, inst)
	}

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Lock the parent environment row to serialize concurrent provider snapshots and reject missing/deleted envs.
	lockSQL, lockArgs, buildErr := s.getQueryBuilder().
		Select("id").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("FOR UPDATE").
		ToSql()
	if buildErr != nil {
		err = errors.Wrap(buildErr, "failed to build environment lock sql")
		return nil, err
	}
	var lockedEnvID string
	if err = tx.Get(&lockedEnvID, lockSQL, lockArgs...); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentEnvironment", envID)
			return nil, err
		}
		return nil, errors.Wrapf(err, "failed to lock AgentEnvironment id=%s", envID)
	}

	nowMillis := model.GetMillis()
	markProbedQuery := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("metadata", sq.Expr(`COALESCE(metadata, '{}'::jsonb) || '{"providers_probed":true}'::jsonb`)).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", nowMillis)).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("RETURNING id, owneruserid, status, lastheartbeatat, updateat")
	var updatedEnvRow struct {
		Id              string `db:"id"`
		OwnerUserId     string `db:"owneruserid"`
		Status          string `db:"status"`
		LastHeartbeatAt int64  `db:"lastheartbeatat"`
		UpdateAt        int64  `db:"updateat"`
	}

	if len(prepared) == 0 {
		delQuery := s.getQueryBuilder().
			Delete(agentProviderInstancesTbl).
			Where(sq.Eq{"environmentid": envID})
		if _, err = tx.ExecBuilder(delQuery); err != nil {
			return nil, errors.Wrapf(err, "failed to clear AgentProviderInstances for env=%s", envID)
		}
		if err = tx.GetBuilder(&updatedEnvRow, markProbedQuery); err != nil {
			return nil, errors.Wrapf(err, "failed to persist providers_probed marker for env=%s", envID)
		}
		if err = tx.Commit(); err != nil {
			return nil, errors.Wrap(err, "commit_transaction")
		}
		return &model.AgentEnvironment{
			Id:              updatedEnvRow.Id,
			OwnerUserId:     updatedEnvRow.OwnerUserId,
			Status:          model.AgentEnvironmentStatus(updatedEnvRow.Status),
			LastHeartbeatAt: updatedEnvRow.LastHeartbeatAt,
			UpdateAt:        updatedEnvRow.UpdateAt,
		}, nil
	}

	keptIDs := make([]string, 0, len(prepared))
	for _, inst := range prepared {
		capsJSON, marshalErr := json.Marshal(inst.Capabilities)
		if marshalErr != nil {
			err = errors.Wrap(marshalErr, "failed to marshal provider capabilities")
			return nil, err
		}
		modelsJSON, marshalErr := json.Marshal(inst.Models)
		if marshalErr != nil {
			err = errors.Wrap(marshalErr, "failed to marshal provider models")
			return nil, err
		}

		upsertSQL, args, buildErr := s.getQueryBuilder().
			Insert(agentProviderInstancesTbl).
			Columns(
				"id",
				"environmentid",
				"driverkind",
				"instancekey",
				"displayname",
				"enabled",
				"status",
				"version",
				"authstatus",
				"capabilities",
				"models",
				"updateat",
			).
			Values(
				inst.Id,
				inst.EnvironmentId,
				string(inst.DriverKind),
				inst.InstanceKey,
				inst.DisplayName,
				inst.Enabled,
				inst.Status,
				inst.Version,
				string(inst.AuthStatus),
				string(capsJSON),
				string(modelsJSON),
				inst.UpdateAt,
			).
			Suffix(`ON CONFLICT (environmentid, driverkind, instancekey) DO UPDATE SET
				displayname = EXCLUDED.displayname,
				enabled = EXCLUDED.enabled,
				status = EXCLUDED.status,
				version = EXCLUDED.version,
				authstatus = EXCLUDED.authstatus,
				capabilities = EXCLUDED.capabilities,
				models = EXCLUDED.models,
				updateat = EXCLUDED.updateat
				RETURNING id`).
			ToSql()
		if buildErr != nil {
			err = errors.Wrap(buildErr, "failed to build provider upsert sql")
			return nil, err
		}

		var persistedID string
		if err = tx.Get(&persistedID, upsertSQL, args...); err != nil {
			return nil, errors.Wrapf(err, "failed to upsert AgentProviderInstance env=%s key=%s", envID, inst.InstanceKey)
		}
		keptIDs = append(keptIDs, persistedID)
	}

	cleanupQuery := s.getQueryBuilder().
		Delete(agentProviderInstancesTbl).
		Where(sq.Eq{"environmentid": envID}).
		Where(sq.NotEq{"id": keptIDs})
	if _, err = tx.ExecBuilder(cleanupQuery); err != nil {
		return nil, errors.Wrapf(err, "failed to prune stale AgentProviderInstances for env=%s", envID)
	}

	if err = tx.GetBuilder(&updatedEnvRow, markProbedQuery); err != nil {
		return nil, errors.Wrapf(err, "failed to persist providers_probed marker for env=%s", envID)
	}

	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return &model.AgentEnvironment{
		Id:              updatedEnvRow.Id,
		OwnerUserId:     updatedEnvRow.OwnerUserId,
		Status:          model.AgentEnvironmentStatus(updatedEnvRow.Status),
		LastHeartbeatAt: updatedEnvRow.LastHeartbeatAt,
		UpdateAt:        updatedEnvRow.UpdateAt,
	}, nil
}

func (s *SqlAgentHarnessStore) ListProviderInstancesByEnv(rctx request.CTX, envID string) ([]*model.AgentProviderInstance, error) {
	query := s.getQueryBuilder().
		Select(
			"id",
			"environmentid",
			"driverkind",
			"instancekey",
			"displayname",
			"enabled",
			"status",
			"version",
			"authstatus",
			"capabilities",
			"models",
			"updateat",
		).
		From(agentProviderInstancesTbl).
		Where(sq.Eq{"environmentid": envID}).
		OrderBy("driverkind ASC", "instancekey ASC")

	var rows []agentProviderInstanceRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentProviderInstances for env=%s", envID)
	}

	res := make([]*model.AgentProviderInstance, 0, len(rows))
	for i := range rows {
		inst, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		res = append(res, inst)
	}
	return res, nil
}

// --- Threads ---

func (s *SqlAgentHarnessStore) threadSelectBuilder() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"owneruserid",
			"environmentid",
			"channelid",
			"rootpostid",
			"botuserid",
			"title",
			"titlesource",
			"driverkind",
			"providerinstanceid",
			"nativethreadid",
			"model",
			"reasoningeffort",
			"runtimemode",
			"interactionmode",
			"cwd",
			"tokenusage",
			"archivedat",
			"createat",
			"updateat",
			"deleteat",
		).
		From(agentThreadsTable)
}

func (s *SqlAgentHarnessStore) SaveThread(rctx request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	thread = thread.Clone()
	thread.PreSave()
	if err := thread.IsValid(); err != nil {
		return nil, err
	}

	usageJSON, err := json.Marshal(thread.TokenUsage)
	if err != nil {
		return nil, errors.Wrap(err, "failed to marshal thread token usage")
	}

	query := s.getQueryBuilder().
		Insert(agentThreadsTable).
		Columns(
			"id",
			"owneruserid",
			"environmentid",
			"channelid",
			"rootpostid",
			"botuserid",
			"title",
			"titlesource",
			"driverkind",
			"providerinstanceid",
			"nativethreadid",
			"model",
			"reasoningeffort",
			"runtimemode",
			"interactionmode",
			"cwd",
			"tokenusage",
			"archivedat",
			"createat",
			"updateat",
			"deleteat",
		).
		Values(
			thread.Id,
			thread.OwnerUserId,
			thread.EnvironmentId,
			thread.ChannelId,
			thread.RootPostId,
			thread.BotUserId,
			thread.Title,
			string(thread.TitleSource),
			string(thread.DriverKind),
			thread.ProviderInstanceId,
			thread.NativeThreadId,
			thread.Model,
			thread.ReasoningEffort,
			string(thread.RuntimeMode),
			string(thread.InteractionMode),
			thread.Cwd,
			string(usageJSON),
			thread.ArchivedAt,
			thread.CreateAt,
			thread.UpdateAt,
			thread.DeleteAt,
		)

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		if IsUniqueConstraintError(err, []string{"idx_agentthreads_rootpostid"}) {
			return nil, store.NewErrConflict("AgentThread", err, "root_post_id="+thread.RootPostId)
		}
		return nil, errors.Wrap(err, "failed to save AgentThread")
	}

	return thread, nil
}

func (s *SqlAgentHarnessStore) GetThread(rctx request.CTX, id string) (*model.AgentThread, error) {
	query := s.threadSelectBuilder().Where(sq.Eq{"id": id, "deleteat": 0})
	var row agentThreadRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilderCtx(rctx.Context(), &row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentThread", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentThread id=%s", id)
	}
	return row.toModel()
}

func (s *SqlAgentHarnessStore) GetThreadByRootPostID(rctx request.CTX, rootPostID string) (*model.AgentThread, error) {
	query := s.threadSelectBuilder().Where(sq.Eq{"rootpostid": rootPostID, "deleteat": 0})
	var row agentThreadRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentThread", "root_post_id="+rootPostID)
		}
		return nil, errors.Wrapf(err, "failed to get AgentThread by root_post_id=%s", rootPostID)
	}
	return row.toModel()
}

func (s *SqlAgentHarnessStore) ListThreadsByOwner(rctx request.CTX, ownerUserID string, opts model.AgentThreadListOptions) ([]*model.AgentThread, error) {
	perPage := opts.PerPage
	if perPage <= 0 {
		perPage = agentThreadDefaultPerPage
	} else if perPage > agentThreadMaxPerPage {
		perPage = agentThreadMaxPerPage
	}
	page := max(opts.Page, 0)

	query := s.threadSelectBuilder().
		Where(sq.Eq{"owneruserid": ownerUserID, "deleteat": 0})

	if opts.Archived != nil {
		if *opts.Archived {
			query = query.Where(sq.Gt{"archivedat": 0})
		} else {
			query = query.Where(sq.Eq{"archivedat": 0})
		}
	}

	query = query.
		OrderBy("updateat DESC", "id DESC").
		Limit(uint64(perPage)).
		Offset(uint64(page) * uint64(perPage))

	var rows []agentThreadRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentThreads for owner=%s", ownerUserID)
	}

	threads := make([]*model.AgentThread, 0, len(rows))
	for i := range rows {
		th, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		threads = append(threads, th)
	}
	if err := s.populateThreadStatuses(rctx, threads); err != nil {
		return nil, err
	}
	return threads, nil
}

func (s *SqlAgentHarnessStore) populateThreadStatuses(rctx request.CTX, threads []*model.AgentThread) error {
	if len(threads) == 0 {
		return nil
	}
	threadIDs := make([]string, 0, len(threads))
	for _, th := range threads {
		if th != nil && th.Id != "" {
			threadIDs = append(threadIDs, th.Id)
		}
	}
	if len(threadIDs) == 0 {
		return nil
	}

	// 1. Pending runtime requests take highest priority (waiting_input / waiting_approval).
	type pendingReqRow struct {
		AgentThreadId string `db:"agentthreadid"`
		Kind          string `db:"kind"`
	}
	reqQuery := s.getQueryBuilder().
		Select("agentthreadid", "kind").
		From(agentRuntimeRequestsTable).
		Where(sq.Eq{
			"agentthreadid": threadIDs,
			"status":        string(model.AgentRuntimeRequestStatusPending),
		}).
		OrderBy("createat ASC")
	var pendingRows []pendingReqRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&pendingRows, reqQuery); err != nil {
		return errors.Wrap(err, "failed to load pending runtime request statuses for AgentThreads")
	}
	statusByThread := make(map[string]string, len(threads))
	for _, pr := range pendingRows {
		if _, exists := statusByThread[pr.AgentThreadId]; exists {
			continue
		}
		if pr.Kind == string(model.AgentRuntimeRequestKindUserInput) {
			statusByThread[pr.AgentThreadId] = "waiting_input"
		} else {
			statusByThread[pr.AgentThreadId] = "waiting_approval"
		}
	}

	// 2. Latest run per thread for threads without a pending runtime request.
	type latestRunRow struct {
		AgentThreadId string `db:"agentthreadid"`
		Status        string `db:"status"`
	}
	runQuery := s.getQueryBuilder().
		Select("DISTINCT ON (agentthreadid) agentthreadid", "status").
		From(agentRunsTable).
		Where(sq.Eq{"agentthreadid": threadIDs}).
		OrderBy("agentthreadid ASC", "createat DESC", "id DESC")
	var runRows []latestRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&runRows, runQuery); err != nil {
		return errors.Wrap(err, "failed to load latest run statuses for AgentThreads")
	}
	for _, rr := range runRows {
		if _, exists := statusByThread[rr.AgentThreadId]; exists {
			continue
		}
		switch model.AgentRunStatus(rr.Status) {
		case model.AgentRunStatusWaitingApproval:
			statusByThread[rr.AgentThreadId] = "waiting_approval"
		case model.AgentRunStatusWaitingInput:
			statusByThread[rr.AgentThreadId] = "waiting_input"
		case model.AgentRunStatusQueued, model.AgentRunStatusProvisioningEnvironment, model.AgentRunStatusRunning:
			statusByThread[rr.AgentThreadId] = "running"
		case model.AgentRunStatusFailed:
			statusByThread[rr.AgentThreadId] = "error"
		}
	}

	for _, th := range threads {
		if th == nil {
			continue
		}
		if st, ok := statusByThread[th.Id]; ok {
			th.Status = st
		} else {
			th.Status = "idle"
		}
	}
	return nil
}

func (s *SqlAgentHarnessStore) UpdateThread(rctx request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	thread = thread.Clone()
	thread.PreUpdate()
	if err := thread.IsValid(); err != nil {
		return nil, err
	}

	usageJSON, err := json.Marshal(thread.TokenUsage)
	if err != nil {
		return nil, errors.Wrap(err, "failed to marshal thread token usage")
	}

	// Do not overwrite archivedat here; archiving is exclusively managed by SetThreadArchived
	// so concurrent finalization updates cannot clobber an archive transition.
	sqlStr, args, err := s.getQueryBuilder().
		Update(agentThreadsTable).
		SetMap(map[string]any{
			"title":              thread.Title,
			"titlesource":        string(thread.TitleSource),
			"driverkind":         string(thread.DriverKind),
			"providerinstanceid": thread.ProviderInstanceId,
			"nativethreadid":     thread.NativeThreadId,
			"model":              thread.Model,
			"reasoningeffort":    thread.ReasoningEffort,
			"runtimemode":        string(thread.RuntimeMode),
			"interactionmode":    string(thread.InteractionMode),
			"cwd":                thread.Cwd,
			"tokenusage":         string(usageJSON),
			"updateat":           thread.UpdateAt,
		}).
		Where(sq.Eq{"id": thread.Id, "deleteat": 0}).
		Suffix(`RETURNING id, owneruserid, environmentid, channelid, rootpostid, botuserid,
			title, titlesource, driverkind, providerinstanceid, nativethreadid, model, reasoningeffort,
			runtimemode, interactionmode, cwd, tokenusage, archivedat, createat, updateat, deleteat`).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build UpdateThread sql")
	}

	var row agentThreadRow
	if err := s.GetMaster().Get(&row, sqlStr, args...); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentThread", thread.Id)
		}
		return nil, errors.Wrapf(err, "failed to update AgentThread id=%s", thread.Id)
	}

	return row.toModel()
}

// PatchThread updates ONLY the explicitly populated columns on AgentThread so concurrent
// unrelated edits (e.g., title, native thread ID, or token usage updates) never clobber
// RuntimeMode promoted by acceptForSession or other independent fields (Major #2).
func (s *SqlAgentHarnessStore) PatchThread(rctx request.CTX, id string, patch *model.AgentThreadPatch) (*model.AgentThread, error) {
	if !model.IsValidId(id) {
		return nil, store.NewErrInvalidInput("AgentThread", "id", id)
	}
	if patch == nil || !patch.HasChanges() {
		return s.GetThread(rctx, id)
	}

	updates := make(map[string]any, 12)
	if patch.Title != nil {
		if utf8.RuneCountInString(*patch.Title) > model.AgentThreadTitleMaxRunes {
			return nil, store.NewErrInvalidInput("AgentThread", "title", *patch.Title)
		}
		updates["title"] = *patch.Title
	}
	if patch.TitleSource != nil {
		if !patch.TitleSource.IsValid() {
			return nil, store.NewErrInvalidInput("AgentThread", "title_source", string(*patch.TitleSource))
		}
		updates["titlesource"] = string(*patch.TitleSource)
	}
	if patch.DriverKind != nil {
		if !patch.DriverKind.IsValid() {
			return nil, store.NewErrInvalidInput("AgentThread", "driver_kind", string(*patch.DriverKind))
		}
		updates["driverkind"] = string(*patch.DriverKind)
	}
	if patch.ProviderInstanceId != nil {
		if *patch.ProviderInstanceId != "" && !model.IsValidId(*patch.ProviderInstanceId) {
			return nil, store.NewErrInvalidInput("AgentThread", "provider_instance_id", *patch.ProviderInstanceId)
		}
		updates["providerinstanceid"] = *patch.ProviderInstanceId
	}
	if patch.NativeThreadId != nil {
		if utf8.RuneCountInString(*patch.NativeThreadId) > model.AgentNativeIdMaxRunes {
			return nil, store.NewErrInvalidInput("AgentThread", "native_thread_id", *patch.NativeThreadId)
		}
		updates["nativethreadid"] = *patch.NativeThreadId
	}
	if patch.Model != nil {
		if utf8.RuneCountInString(*patch.Model) > model.AgentModelNameMaxRunes {
			return nil, store.NewErrInvalidInput("AgentThread", "model", *patch.Model)
		}
		updates["model"] = *patch.Model
	}
	if patch.ReasoningEffort != nil {
		if !model.IsValidAgentReasoningEffort(*patch.ReasoningEffort) {
			return nil, store.NewErrInvalidInput("AgentThread", "reasoning_effort", *patch.ReasoningEffort)
		}
		updates["reasoningeffort"] = *patch.ReasoningEffort
	}
	if patch.RuntimeMode != nil {
		if !patch.RuntimeMode.IsValid() {
			return nil, store.NewErrInvalidInput("AgentThread", "runtime_mode", string(*patch.RuntimeMode))
		}
		updates["runtimemode"] = string(*patch.RuntimeMode)
	}
	if patch.InteractionMode != nil {
		if !patch.InteractionMode.IsValid() {
			return nil, store.NewErrInvalidInput("AgentThread", "interaction_mode", string(*patch.InteractionMode))
		}
		updates["interactionmode"] = string(*patch.InteractionMode)
	}
	if patch.Cwd != nil {
		if utf8.RuneCountInString(*patch.Cwd) > model.AgentThreadCwdMaxRunes {
			return nil, store.NewErrInvalidInput("AgentThread", "cwd", *patch.Cwd)
		}
		updates["cwd"] = *patch.Cwd
	}
	if patch.TokenUsage != nil {
		usageJSON, err := json.Marshal(*patch.TokenUsage)
		if err != nil {
			return nil, errors.Wrap(err, "failed to marshal thread token usage")
		}
		updates["tokenusage"] = string(usageJSON)
	}
	updates["updateat"] = model.GetMillis()

	sqlStr, args, err := s.getQueryBuilder().
		Update(agentThreadsTable).
		SetMap(updates).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix(`RETURNING id, owneruserid, environmentid, channelid, rootpostid, botuserid,
			title, titlesource, driverkind, providerinstanceid, nativethreadid, model, reasoningeffort,
			runtimemode, interactionmode, cwd, tokenusage, archivedat, createat, updateat, deleteat`).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build PatchThread sql")
	}

	var row agentThreadRow
	if err := s.GetMaster().Get(&row, sqlStr, args...); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentThread", id)
		}
		return nil, errors.Wrapf(err, "failed to patch AgentThread id=%s", id)
	}

	return row.toModel()
}

func (s *SqlAgentHarnessStore) SetThreadArchived(rctx request.CTX, id string, archivedAt int64) error {
	query := s.getQueryBuilder().
		Update(agentThreadsTable).
		Set("archivedat", archivedAt).
		Set("updateat", model.GetMillis()).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to set archived on AgentThread id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on SetThreadArchived")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentThread", id)
	}
	return nil
}

func (s *SqlAgentHarnessStore) ArchiveThreadIfNoUncoveredActiveRuns(rctx request.CTX, id string, archivedAt int64, coveredRunIDs []string) error {
	if archivedAt <= 0 {
		archivedAt = model.GetMillis()
	}
	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Acquire FOR UPDATE on agentthreads (mutually exclusive with SaveRun's FOR SHARE) so no peer
	// can admit a new run while we verify active runs and commit ArchivedAt.
	lockThreadQuery := s.getQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix("FOR UPDATE")
	var lockedID string
	if err = tx.GetBuilder(&lockedID, lockThreadQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentThread", id)
			return err
		}
		return errors.Wrapf(err, "failed to lock AgentThread id=%s for archive", id)
	}

	var activeIDs []string
	activeQuery := s.getQueryBuilder().
		Select("id").
		From(agentRunsTable).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        activeAgentRunStatuses,
		})
	if err = tx.SelectBuilder(&activeIDs, activeQuery); err != nil {
		return errors.Wrapf(err, "failed to check active runs on ArchiveThread id=%s", id)
	}
	covered := make(map[string]struct{}, len(coveredRunIDs))
	for _, rid := range coveredRunIDs {
		covered[rid] = struct{}{}
	}
	for _, rid := range activeIDs {
		if _, ok := covered[rid]; !ok {
			err = store.ErrAgentThreadHasActiveRuns
			return err
		}
	}

	updQuery := s.getQueryBuilder().
		Update(agentThreadsTable).
		Set("archivedat", archivedAt).
		Set("updateat", archivedAt).
		Where(sq.Eq{"id": id, "deleteat": 0})
	if _, err = tx.ExecBuilder(updQuery); err != nil {
		return errors.Wrapf(err, "failed to archive AgentThread id=%s", id)
	}
	if err = tx.Commit(); err != nil {
		return errors.Wrap(err, "commit_transaction")
	}
	return nil
}

func (s *SqlAgentHarnessStore) DeleteThread(rctx request.CTX, id string, deleteAt int64) error {
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	delThreadQuery := s.getQueryBuilder().
		Update(agentThreadsTable).
		Set("deleteat", deleteAt).
		Set("updateat", deleteAt).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := tx.ExecBuilder(delThreadQuery)
	if err != nil {
		return errors.Wrapf(err, "failed to delete AgentThread id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on DeleteThread")
	}
	if n == 0 {
		err = store.NewErrNotFound("AgentThread", id)
		return err
	}

	interruptRunsQuery := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", "thread_deleted").
		Set("errormessage", "Thread was deleted").
		Set("completedat", deleteAt).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        activeAgentRunStatuses,
		})
	if _, err = tx.ExecBuilder(interruptRunsQuery); err != nil {
		return errors.Wrapf(err, "failed to interrupt active AgentRuns on DeleteThread id=%s", id)
	}

	cancelReqsQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusCancelled)).
		Set("resolvedat", deleteAt).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        string(model.AgentRuntimeRequestStatusPending),
		})
	if _, err = tx.ExecBuilder(cancelReqsQuery); err != nil {
		return errors.Wrapf(err, "failed to cancel pending AgentRuntimeRequests on DeleteThread id=%s", id)
	}

	if err = tx.Commit(); err != nil {
		return errors.Wrap(err, "commit_transaction")
	}
	return nil
}

func (s *SqlAgentHarnessStore) DeleteThreadIfNoUncoveredActiveRuns(rctx request.CTX, id string, deleteAt int64, coveredRunIDs []string, pendingPostErrorCode string) error {
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	runErrCode := strings.TrimSpace(pendingPostErrorCode)
	if runErrCode == "" {
		runErrCode = "thread_deleted"
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Acquire FOR UPDATE on agentthreads (mutually exclusive with SaveRun's FOR SHARE) so a peer
	// cannot admit a new active run between our active-run scan and soft-delete commit.
	lockThreadQuery := s.getQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix("FOR UPDATE")
	var lockedID string
	if err = tx.GetBuilder(&lockedID, lockThreadQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentThread", id)
			return err
		}
		return errors.Wrapf(err, "failed to lock AgentThread id=%s for delete", id)
	}

	var activeIDs []string
	activeQuery := s.getQueryBuilder().
		Select("id").
		From(agentRunsTable).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        activeAgentRunStatuses,
		})
	if err = tx.SelectBuilder(&activeIDs, activeQuery); err != nil {
		return errors.Wrapf(err, "failed to check active runs on DeleteThread id=%s", id)
	}
	covered := make(map[string]struct{}, len(coveredRunIDs))
	for _, rid := range coveredRunIDs {
		covered[rid] = struct{}{}
	}
	for _, rid := range activeIDs {
		if _, ok := covered[rid]; !ok {
			err = store.ErrAgentThreadHasActiveRuns
			return err
		}
	}

	delThreadQuery := s.getQueryBuilder().
		Update(agentThreadsTable).
		Set("deleteat", deleteAt).
		Set("updateat", deleteAt).
		Where(sq.Eq{"id": id, "deleteat": 0})
	if _, err = tx.ExecBuilder(delThreadQuery); err != nil {
		return errors.Wrapf(err, "failed to delete AgentThread id=%s", id)
	}

	// Transition any remaining covered active runs with the durable post-repair marker so the
	// soft-deleted-thread repair sweep finalizes their response posts cleanly.
	interruptRunsQuery := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", runErrCode).
		Set("errormessage", "Thread was deleted").
		Set("completedat", deleteAt).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        activeAgentRunStatuses,
		})
	if _, err = tx.ExecBuilder(interruptRunsQuery); err != nil {
		return errors.Wrapf(err, "failed to interrupt active AgentRuns on DeleteThread id=%s", id)
	}

	cancelReqsQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusCancelled)).
		Set("resolvedat", deleteAt).
		Where(sq.Eq{
			"agentthreadid": id,
			"status":        string(model.AgentRuntimeRequestStatusPending),
		})
	if _, err = tx.ExecBuilder(cancelReqsQuery); err != nil {
		return errors.Wrapf(err, "failed to cancel pending AgentRuntimeRequests on DeleteThread id=%s", id)
	}

	if err = tx.Commit(); err != nil {
		return errors.Wrap(err, "commit_transaction")
	}
	return nil
}

// --- Runs ---

const agentRunReturningCols = "id, agentthreadid, triggerpostid, responsepostid, nativeturnid, driverkind, model, status, errorcode, errormessage, usage, startedat, completedat, createat"

func (s *SqlAgentHarnessStore) runSelectBuilder() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"agentthreadid",
			"triggerpostid",
			"responsepostid",
			"nativeturnid",
			"driverkind",
			"model",
			"status",
			"errorcode",
			"errormessage",
			"usage",
			"startedat",
			"completedat",
			"createat",
		).
		From(agentRunsTable)
}

func (s *SqlAgentHarnessStore) SaveRun(rctx request.CTX, run *model.AgentRun) (*model.AgentRun, error) {
	run = run.Clone()
	run.PreSave()
	if err := run.IsValid(); err != nil {
		return nil, err
	}

	usageJSON, err := json.Marshal(run.Usage)
	if err != nil {
		return nil, errors.Wrap(err, "failed to marshal run usage")
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Enforce global canonical lock order: AgentEnvironments (FOR SHARE) -> AgentThreads (FOR SHARE)
	// -> AgentRuns, eliminating any lock-ordering cycle with ConfirmRuntimeRequestDeliveryFenced
	// (AgentEnvironments FOR UPDATE -> AgentThreads FOR UPDATE) (Major #1), and atomically capture
	// the parent environment's committed owner & revision inside this admission transaction (Major #3).
	_, envOwnerNodeID, envRevision, err := s.lockEnvAndThreadShareTx(tx, run.AgentThreadId, true, "SaveRun")
	if err != nil {
		return nil, err
	}
	run.AdmittedEnvNodeID = envOwnerNodeID
	run.AdmittedEnvRevision = envRevision

	query := s.getQueryBuilder().
		Insert(agentRunsTable).
		Columns(
			"id",
			"agentthreadid",
			"triggerpostid",
			"responsepostid",
			"nativeturnid",
			"driverkind",
			"model",
			"status",
			"errorcode",
			"errormessage",
			"usage",
			"startedat",
			"completedat",
			"createat",
		).
		Values(
			run.Id,
			run.AgentThreadId,
			run.TriggerPostId,
			run.ResponsePostId,
			run.NativeTurnId,
			string(run.DriverKind),
			run.Model,
			string(run.Status),
			run.ErrorCode,
			run.ErrorMessage,
			string(usageJSON),
			run.StartedAt,
			run.CompletedAt,
			run.CreateAt,
		)

	if _, err = tx.ExecBuilder(query); err != nil {
		return nil, errors.Wrap(err, "failed to save AgentRun")
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return run, nil
}

func (s *SqlAgentHarnessStore) GetRun(rctx request.CTX, id string) (*model.AgentRun, error) {
	query := s.runSelectBuilder().Where(sq.Eq{"id": id})
	var row agentRunRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilderCtx(rctx.Context(), &row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentRun", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentRun id=%s", id)
	}
	return row.toModel()
}

func (s *SqlAgentHarnessStore) GetRunByResponsePostID(rctx request.CTX, responsePostID string) (*model.AgentRun, error) {
	if responsePostID == "" {
		return nil, store.NewErrNotFound("AgentRun", "response_post_id=")
	}
	query := s.runSelectBuilder().
		Where(sq.Eq{"responsepostid": responsePostID}).
		OrderBy("createat DESC").
		Limit(1)

	var row agentRunRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentRun", "response_post_id="+responsePostID)
		}
		return nil, errors.Wrapf(err, "failed to get AgentRun by response_post_id=%s", responsePostID)
	}
	return row.toModel()
}

func (s *SqlAgentHarnessStore) ListRunsByThread(rctx request.CTX, agentThreadID string, limit int) ([]*model.AgentRun, error) {
	query := s.runSelectBuilder().
		Where(sq.Eq{"agentthreadid": agentThreadID}).
		OrderBy("createat ASC", "id ASC")
	if limit > 0 {
		query = query.Limit(uint64(limit))
	}

	var rows []agentRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentRuns for thread=%s", agentThreadID)
	}

	runs := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		r, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		runs = append(runs, r)
	}
	return runs, nil
}

func (s *SqlAgentHarnessStore) ListQueuedRunsByEnvironment(rctx request.CTX, envID string) ([]*model.AgentRun, error) {
	if envID == "" {
		return []*model.AgentRun{}, nil
	}
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{
			"environmentid": envID,
			"deleteat":      0,
			"archivedat":    0,
		}).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build thread subquery for ListQueuedRunsByEnvironment")
	}

	query := s.runSelectBuilder().
		Where(sq.Eq{"status": string(model.AgentRunStatusQueued)}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...)).
		OrderBy("createat ASC", "id ASC")

	var rows []agentRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list queued AgentRuns for env=%s", envID)
	}

	runs := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		r, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		runs = append(runs, r)
	}
	return runs, nil
}

func (s *SqlAgentHarnessStore) ListActiveRunsByEnvironment(rctx request.CTX, envID string, includePendingRevoked bool) ([]*model.AgentRun, error) {
	if envID == "" {
		return []*model.AgentRun{}, nil
	}
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build thread subquery for ListActiveRunsByEnvironment")
	}

	statusFilter := sq.Sqlizer(sq.Eq{"status": activeAgentRunStatuses})
	if includePendingRevoked {
		statusFilter = sq.Or{
			sq.Eq{"status": activeAgentRunStatuses},
			sq.Eq{
				"status":    string(model.AgentRunStatusInterrupted),
				"errorcode": "access_revoked_pending",
			},
		}
	}

	query := s.runSelectBuilder().
		Where(statusFilter).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...)).
		OrderBy("createat ASC", "id ASC")

	var rows []agentRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list active AgentRuns for env=%s", envID)
	}

	runs := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		r, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		runs = append(runs, r)
	}
	return runs, nil
}

// ListPendingRevokedRunsByEnvironment returns ONLY already-interrupted runs with
// errorcode='access_revoked_pending' for envID (NEVER active runs), so revocation lookup can
// never pull a concurrently admitted active run into cancellation projection (Major #8).
func (s *SqlAgentHarnessStore) ListPendingRevokedRunsByEnvironment(rctx request.CTX, envID string) ([]*model.AgentRun, error) {
	if envID == "" {
		return []*model.AgentRun{}, nil
	}
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build thread subquery for ListPendingRevokedRunsByEnvironment")
	}

	query := s.runSelectBuilder().
		Where(sq.Eq{
			"status":    string(model.AgentRunStatusInterrupted),
			"errorcode": "access_revoked_pending",
		}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...)).
		OrderBy("createat ASC", "id ASC")

	var rows []agentRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list pending revoked AgentRuns for env=%s", envID)
	}

	runs := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		r, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		runs = append(runs, r)
	}
	return runs, nil
}

func (s *SqlAgentHarnessStore) FinalizePendingRevokedRuns(rctx request.CTX, envID string, runIDs []string) error {
	return s.TransitionPendingRevokedRunsToCode(rctx, envID, runIDs, "access_revoked")
}

// TransitionPendingRevokedRunsToCode atomically updates interrupted access_revoked_pending runs
// for envID to nextErrorCode (e.g. a durable post-repair marker before response-post finalization
// succeeds, or final "access_revoked") (Major #8).
func (s *SqlAgentHarnessStore) TransitionPendingRevokedRunsToCode(rctx request.CTX, envID string, runIDs []string, nextErrorCode string) error {
	if envID == "" || len(runIDs) == 0 {
		return nil
	}
	if strings.TrimSpace(nextErrorCode) == "" {
		nextErrorCode = "access_revoked"
	}
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		return errors.Wrap(err, "failed to build thread subquery for TransitionPendingRevokedRunsToCode")
	}

	query := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("errorcode", nextErrorCode).
		Where(sq.Eq{
			"id":        runIDs,
			"status":    string(model.AgentRunStatusInterrupted),
			"errorcode": "access_revoked_pending",
		}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		return errors.Wrapf(err, "failed to transition pending revoked AgentRuns for env=%s", envID)
	}
	return nil
}

// UpdateResponsePostIfUnmodified atomically updates a response post inside a row-locked
// PostgreSQL transaction ONLY if the post is undeleted, its UpdateAt matches expectedUpdateAt
// (when expectedUpdateAt > 0), and its harness_status prop is still nonterminal. Returns
// *store.ErrConflict if another pod already modified or finalized the post (Major #1).
func (s *SqlAgentHarnessStore) UpdateResponsePostIfUnmodified(
	rctx request.CTX,
	postID string,
	expectedUpdateAt int64,
	message string,
	props model.StringInterface,
) (*model.Post, error) {
	if postID == "" {
		return nil, store.NewErrInvalidInput("Post", "id", postID)
	}
	tx, err := s.GetMaster().BeginWithContext(rctx.Context(), nil)
	if err != nil {
		return nil, errors.Wrapf(err, "failed to begin transaction for UpdateResponsePostIfUnmodified post=%s", postID)
	}
	defer finalizeTransactionX(tx, &err)

	selQuery := s.getQueryBuilder().
		Select(postSliceColumnsWithName("Posts")...).
		From("Posts").
		Where(sq.Eq{"Posts.Id": postID}).
		Suffix("FOR UPDATE")

	var existing model.Post
	if err = tx.GetBuilder(&existing, selQuery); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("Post", postID)
		}
		return nil, errors.Wrapf(err, "failed to lock Post id=%s for conditional update", postID)
	}
	if existing.DeleteAt != 0 {
		return nil, store.NewErrNotFound("Post", postID)
	}
	if expectedUpdateAt > 0 && existing.UpdateAt != expectedUpdateAt {
		return nil, store.NewErrConflict("Post", nil, "post updateat modified concurrently")
	}
	if statusStr, _ := existing.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
		return nil, store.NewErrConflict("Post", nil, "post already finalized")
	}

	updated := existing.Clone()
	now := model.GetMillis()
	if message != "" || updated.Message == "" {
		if updated.Message != message {
			updated.EditAt = now
		}
		updated.Message = message
	}
	for k, v := range props {
		updated.AddProp(k, v)
	}
	nextUpdateAt := now
	if nextUpdateAt <= existing.UpdateAt {
		nextUpdateAt = existing.UpdateAt + 1
	}
	updated.UpdateAt = nextUpdateAt

	updQuery := s.getQueryBuilder().
		Update("Posts").
		Set("Message", updated.Message).
		Set("Props", model.StringInterfaceToJSON(updated.Props)).
		Set("UpdateAt", updated.UpdateAt).
		Set("EditAt", updated.EditAt).
		Where(sq.Eq{
			"Id":       postID,
			"DeleteAt": 0,
			"UpdateAt": existing.UpdateAt,
		})

	res, execErr := tx.ExecBuilder(updQuery)
	if execErr != nil {
		err = errors.Wrapf(execErr, "failed to conditionally update Post id=%s", postID)
		return nil, err
	}
	affected, raErr := res.RowsAffected()
	if raErr != nil {
		err = errors.Wrapf(raErr, "failed to read RowsAffected on UpdateResponsePostIfUnmodified post=%s", postID)
		return nil, err
	}
	if affected == 0 {
		return nil, store.NewErrConflict("Post", nil, "post modified concurrently")
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrapf(err, "failed to commit UpdateResponsePostIfUnmodified post=%s", postID)
	}
	return updated, nil
}

func (s *SqlAgentHarnessStore) UpdateRunStatus(
	rctx request.CTX,
	id string,
	status model.AgentRunStatus,
	nativeTurnID string,
	errorCode string,
	errorMessage string,
	usage *model.AgentTokenUsage,
	completedAt int64,
) error {
	if !status.IsValid() {
		return store.NewErrInvalidInput("AgentRun", "Status", string(status))
	}
	if utf8.RuneCountInString(nativeTurnID) > model.AgentNativeIdMaxRunes {
		return store.NewErrInvalidInput("AgentRun", "NativeTurnId", nativeTurnID)
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}

	ub := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(status)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage)

	if nativeTurnID != "" {
		ub = ub.Set("nativeturnid", nativeTurnID)
	}
	if status == model.AgentRunStatusRunning {
		ub = ub.Set("startedat", sq.Expr("CASE WHEN startedat = 0 THEN ? ELSE startedat END", model.GetMillis()))
	}
	if usage != nil {
		usageJSON, err := json.Marshal(usage)
		if err != nil {
			return errors.Wrap(err, "failed to marshal run usage")
		}
		ub = ub.Set("usage", string(usageJSON))
	}
	if completedAt > 0 {
		ub = ub.Set("completedat", completedAt)
	}

	// Never allow a late event to reopen or mutate an already-terminal run.
	ub = ub.Where(sq.Eq{"id": id}).Where(sq.NotEq{"status": terminalAgentRunStatuses})

	res, err := s.GetMaster().ExecBuilder(ub)
	if err != nil {
		return errors.Wrapf(err, "failed to update AgentRun status id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on UpdateRunStatus")
	}
	if n > 0 {
		return nil
	}

	var existingStatus string
	checkQuery := s.getQueryBuilder().
		Select("status").
		From(agentRunsTable).
		Where(sq.Eq{"id": id})
	if err := s.GetMaster().GetBuilder(&existingStatus, checkQuery); err != nil {
		if err == sql.ErrNoRows {
			return store.NewErrNotFound("AgentRun", id)
		}
		return errors.Wrapf(err, "failed to check AgentRun existence id=%s", id)
	}

	return store.NewErrConflict("AgentRun", errors.New("run is already in terminal status"), "id="+id+" status="+existingStatus)
}

func (s *SqlAgentHarnessStore) UpdateRunStatusFromExpected(
	rctx request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	expectedStatus model.AgentRunStatus,
	status model.AgentRunStatus,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (bool, error) {
	if !expectedStatus.IsValid() || !status.IsValid() {
		return false, store.NewErrInvalidInput("AgentRun", "status", string(status))
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return false, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if completedAt <= 0 && status.IsTerminal() {
		completedAt = model.GetMillis()
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// When clustered ownership fencing is requested (e.g. queued cancel on local owner), lock
	// agentenvironments FOR UPDATE and verify connectednodeid == expectedNodeID before mutating
	// the run row (strict lock order: AgentEnvironments -> AgentRuns -> AgentRuntimeRequests).
	if requireNodeMatch || (envID != "" && expectedNodeID != "") {
		owned, ownErr := s.lockAndVerifyEnvNodeTx(tx, envID, expectedNodeID, requireNodeMatch)
		if ownErr != nil {
			err = ownErr
			return false, err
		}
		if !owned {
			return false, nil
		}
	}

	ub := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(status)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage)
	if completedAt > 0 {
		ub = ub.Set("completedat", completedAt)
	}
	ub = ub.Where(sq.Eq{
		"id":     id,
		"status": string(expectedStatus),
	})

	res, err := tx.ExecBuilder(ub)
	if err != nil {
		return false, errors.Wrapf(err, "failed to CAS AgentRun status id=%s expected=%s", id, expectedStatus)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on UpdateRunStatusFromExpected")
	}
	if n == 0 {
		return false, nil
	}

	// Atomically expire BOTH pending AND undelivered claimed runtime requests on this run in the
	// SAME transaction whenever the run transitions to a terminal status so a crash or concurrent
	// cancellation can never leave pending or replay-claimed requests on a terminal run (Major #3 & #5).
	if status.IsTerminal() {
		expireQuery := s.getQueryBuilder().
			Update(agentRuntimeRequestsTable).
			Set("status", string(model.AgentRuntimeRequestStatusExpired)).
			Set("response", "{}").
			Set("resolvedat", completedAt).
			Where(sq.And{
				sq.Eq{"runid": id},
				sq.Or{
					sq.Eq{"status": string(model.AgentRuntimeRequestStatusPending)},
					sq.Expr("COALESCE(response->'" + runtimeRequestDeliveryMetaKey + "'->>'state', '') <> ''"),
				},
			})
		if _, err = tx.ExecBuilder(expireQuery); err != nil {
			return false, errors.Wrapf(err, "failed to expire pending/undelivered requests for terminal run=%s", id)
		}
	}

	if err = tx.Commit(); err != nil {
		return false, errors.Wrap(err, "commit_transaction")
	}
	return true, nil
}

func (s *SqlAgentHarnessStore) CountActiveRunsByEnv(rctx request.CTX, envID string) (int64, error) {
	query := s.getQueryBuilder().
		Select("COUNT(*)").
		From(agentRunsTable + " r").
		Join(agentThreadsTable + " t ON t.id = r.agentthreadid").
		Where(sq.Eq{
			"t.environmentid": envID,
			"r.status":        activeAgentRunStatuses,
		})

	var count int64
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&count, query); err != nil {
		return 0, errors.Wrapf(err, "failed to count active AgentRuns for env=%s", envID)
	}
	return count, nil
}

func (s *SqlAgentHarnessStore) InterruptAllActiveRuns(rctx request.CTX, envID string, errorCode string, errorMessage string, completedAt int64) (int64, error) {
	runs, err := s.InterruptAllActiveRunsReturning(rctx, envID, errorCode, errorMessage, completedAt)
	return int64(len(runs)), err
}

// InterruptAllActiveRunsReturning transitions all active runs for envID to interrupted inside a
// strictly bounded PostgreSQL transaction (pool acquisition, FOR UPDATE lock, UPDATE ... RETURNING,
// and CommitWithDeadline with poison-on-timeout) and returns ONLY the exact rows transitioned to
// interrupted so callers never project cancellation for runs that already completed or when the
// transaction rolls back (Majors #4 & #9).
func (s *SqlAgentHarnessStore) InterruptAllActiveRunsReturning(rctx request.CTX, envID string, errorCode string, errorMessage string, completedAt int64) ([]*model.AgentRun, error) {
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return nil, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}

	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
	}
	lockCtx, lockCancel := context.WithTimeout(parentCtx, fencedDeliveryLockTimeout)
	txCtx, txCancel := context.WithCancel(context.WithoutCancel(parentCtx))

	tx, closeConn, err := s.GetMaster().BeginBounded(lockCtx, txCtx, nil)
	if err != nil {
		lockCancel()
		txCancel()
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer func() {
		finalizeTransactionX(tx, &err)
		txCancel()
		closeConn()
	}()

	txDeadline := time.Now().Add(fencedDeliveryConfirmTimeout)
	tx.SetTransportDeadline(txDeadline)
	tx.ctx = lockCtx

	// Acquire canonical AgentEnvironments FOR UPDATE lock before mutating AgentRuns so
	// cross-pod force-suspend/delete strictly serializes with ExecuteFencedForEnvAndRun
	// and ConfirmRuntimeRequestDeliveryFenced (Major #4).
	if envID != "" {
		lockEnvQuery := s.getQueryBuilder().
			Select("id").
			From(agentEnvironmentsTable).
			Where(sq.Eq{"id": envID}).
			Suffix("FOR UPDATE")
		var lockedEnvID string
		if lockErr := tx.GetBuilder(&lockedEnvID, lockEnvQuery); lockErr != nil && lockErr != sql.ErrNoRows {
			lockCancel()
			tx.PoisonAndClose()
			err = errors.Wrapf(lockErr, "failed to lock AgentEnvironment id=%s on InterruptAllActiveRunsReturning", envID)
			return nil, err
		}
	}

	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		lockCancel()
		return nil, errors.Wrap(err, "failed to build thread subquery for InterruptAllActiveRunsReturning")
	}

	query := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage).
		Set("completedat", completedAt).
		Where(sq.Eq{"status": activeAgentRunStatuses}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...)).
		Suffix("RETURNING " + agentRunReturningCols)

	var rows []agentRunRow
	if err = tx.SelectBuilder(&rows, query); err != nil {
		lockCancel()
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to interrupt active AgentRuns for env=%s", envID)
	}
	out := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		m, mErr := rows[i].toModel()
		if mErr != nil {
			lockCancel()
			return nil, mErr
		}
		out = append(out, m)
	}
	lockCancel()
	tx.ctx = nil

	if commitErr := tx.CommitWithAbsoluteDeadline(txDeadline, txCancel); commitErr != nil {
		err = errors.Wrap(commitErr, "commit_transaction")
		return nil, err
	}
	return out, nil
}

// ExpireDisconnectedEnvironmentForNode atomically executes disconnect grace-expiry cleanup inside
// ONE bounded PostgreSQL transaction (pool acquisition, lock phase, UPDATE ... RETURNING, request
// expiry, monotonic degraded ownership clear, and CommitWithAbsoluteDeadline + poison-on-timeout):
//  1. Locks AgentEnvironments FOR UPDATE and verifies ConnectedNodeId == expectedNodeID.
//  2. Transitions ONLY still-active AgentRuns to interrupted via UPDATE ... RETURNING.
//  3. Expires pending/undelivered AgentRuntimeRequests for envID in the SAME transaction.
//  4. Clears ConnectedNodeId, sets status='degraded', and monotonically advances UpdateAt via
//     GREATEST(updateat + 1, now) RETURNING updateat.
//
// Because all 4 steps commit or roll back atomically, a completed run is NEVER returned in
// InterruptedRuns, a partial failure NEVER strands interrupted runs on retry, and StatusRevision
// strictly orders cross-pod degraded vs ready broadcasts (Majors #1, #2, #4).
func (s *SqlAgentHarnessStore) ExpireDisconnectedEnvironmentForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (*model.GraceExpiryCleanupResult, error) {
	if envID == "" || expectedNodeID == "" {
		return &model.GraceExpiryCleanupResult{Cleared: false}, nil
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return nil, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}

	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
	}
	lockCtx, lockCancel := context.WithTimeout(parentCtx, fencedDeliveryLockTimeout)
	txCtx, txCancel := context.WithCancel(context.WithoutCancel(parentCtx))

	tx, closeConn, err := s.GetMaster().BeginBounded(lockCtx, txCtx, nil)
	if err != nil {
		lockCancel()
		txCancel()
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer func() {
		finalizeTransactionX(tx, &err)
		txCancel()
		closeConn()
	}()

	txDeadline := time.Now().Add(fencedDeliveryConfirmTimeout)
	tx.SetTransportDeadline(txDeadline)
	tx.ctx = lockCtx

	var envLockRow struct {
		ConnectedNodeID string `db:"connectednodeid"`
		Status          string `db:"status"`
		UpdateAt        int64  `db:"updateat"`
	}
	lockEnvQuery := s.getQueryBuilder().
		Select("connectednodeid", "status", "updateat").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&envLockRow, lockEnvQuery); err != nil {
		lockCancel()
		if err == sql.ErrNoRows {
			tx.ClearTransportDeadline()
			err = nil
			return &model.GraceExpiryCleanupResult{Cleared: false}, nil
		}
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to lock AgentEnvironment id=%s on ExpireDisconnectedEnvironmentForNode", envID)
	}
	connectedNodeID := envLockRow.ConnectedNodeID

	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		lockCancel()
		return nil, errors.Wrap(err, "failed to build thread subquery for ExpireDisconnectedEnvironmentForNode")
	}

	if connectedNodeID != expectedNodeID {
		// Recovery path for an indeterminate COMMIT reply (Major #1): if a prior attempt with
		// the exact same graceOpID already committed interrupts + ownership clear before its
		// COMMIT reply was lost on the wire, recover the exact run set committed by that opID
		// so the caller still runs onDisconnectExpiredRuns with its intact warm streams.
		_, opID, _, _ := model.DecodePostRepairMeta(errorCode)
		if opID != "" {
			recoverQuery := s.getQueryBuilder().
				Select(agentRunReturningCols).
				From(agentRunsTable).
				Where(sq.Eq{"errorcode": errorCode}).
				Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))
			var recoveredRows []agentRunRow
			if rErr := tx.SelectBuilder(&recoveredRows, recoverQuery); rErr != nil {
				lockCancel()
				tx.PoisonAndClose()
				return nil, errors.Wrapf(rErr, "failed to recover graceOpID=%s runs on ExpireDisconnectedEnvironmentForNode env=%s", opID, envID)
			}
			if len(recoveredRows) > 0 {
				recovered := make([]*model.AgentRun, 0, len(recoveredRows))
				for i := range recoveredRows {
					m, mErr := recoveredRows[i].toModel()
					if mErr != nil {
						lockCancel()
						return nil, mErr
					}
					recovered = append(recovered, m)
				}
				tx.ClearTransportDeadline()
				lockCancel()
				return &model.GraceExpiryCleanupResult{
					Cleared:         true,
					Recovered:       true,
					StatusRevision:  envLockRow.UpdateAt,
					InterruptedRuns: recovered,
				}, nil
			}
		}
		tx.ClearTransportDeadline()
		lockCancel()
		return &model.GraceExpiryCleanupResult{Cleared: false}, nil
	}

	interruptQuery := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage).
		Set("completedat", completedAt).
		Where(sq.Eq{"status": activeAgentRunStatuses}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...)).
		Suffix("RETURNING " + agentRunReturningCols)
	var rows []agentRunRow
	if err = tx.SelectBuilder(&rows, interruptQuery); err != nil {
		lockCancel()
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to interrupt active runs on ExpireDisconnectedEnvironmentForNode env=%s", envID)
	}
	// Decode ALL RETURNING rows BEFORE committing so any malformed row aborts and rolls back
	// cleanly instead of returning an error after PostgreSQL has already committed (Major #1).
	interrupted := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		m, mErr := rows[i].toModel()
		if mErr != nil {
			lockCancel()
			return nil, mErr
		}
		interrupted = append(interrupted, m)
	}

	expireReqQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusExpired)).
		Set("resolvedat", completedAt).
		Set("response", sq.Expr("COALESCE(response, '{}'::jsonb) - '"+runtimeRequestDeliveryMetaKey+"'")).
		Where(sq.Or{
			sq.Eq{"status": string(model.AgentRuntimeRequestStatusPending)},
			sq.Expr("COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'state', '') IN (?, ?)",
				model.RuntimeRequestDeliveryPending,
				model.RuntimeRequestDeliveryReplayClaimed,
			),
		}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))
	if _, err = tx.ExecBuilder(expireReqQuery); err != nil {
		lockCancel()
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to expire pending requests on ExpireDisconnectedEnvironmentForNode env=%s", envID)
	}

	var statusRevision int64
	clearEnvQuery := s.getQueryBuilder().
		Update(agentEnvironmentsTable).
		Set("connectednodeid", "").
		Set("status", string(model.AgentEnvStatusDegraded)).
		Set("updateat", sq.Expr("GREATEST(updateat + 1, ?)", completedAt)).
		Where(sq.Eq{
			"id":              envID,
			"deleteat":        0,
			"connectednodeid": expectedNodeID,
		}).
		Suffix("RETURNING updateat")
	if err = tx.GetBuilder(&statusRevision, clearEnvQuery); err != nil {
		lockCancel()
		if err == sql.ErrNoRows {
			tx.ClearTransportDeadline()
			err = nil
			return &model.GraceExpiryCleanupResult{Cleared: false}, nil
		}
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to clear ownership on ExpireDisconnectedEnvironmentForNode env=%s", envID)
	}
	lockCancel()
	tx.ctx = nil

	if commitErr := tx.CommitWithAbsoluteDeadline(txDeadline, txCancel); commitErr != nil {
		err = errors.Wrap(commitErr, "commit_transaction")
		return nil, err
	}
	return &model.GraceExpiryCleanupResult{
		Cleared:         true,
		StatusRevision:  statusRevision,
		InterruptedRuns: interrupted,
	}, nil
}

func (s *SqlAgentHarnessStore) InterruptAllActiveRunsForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (int64, error) {
	return s.interruptRunsForNode(rctx, envID, expectedNodeID, activeAgentRunStatuses, errorCode, errorMessage, completedAt)
}

func (s *SqlAgentHarnessStore) InterruptExecutingRunsForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (int64, error) {
	return s.interruptRunsForNode(rctx, envID, expectedNodeID, executingAgentRunStatuses, errorCode, errorMessage, completedAt)
}

func (s *SqlAgentHarnessStore) lockAndVerifyEnvNodeTx(
	tx *sqlxTxWrapper,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
) (bool, error) {
	if envID == "" {
		return true, nil
	}
	if requireNodeMatch && expectedNodeID == "" {
		return false, nil
	}
	var connectedNodeID string
	lockQuery := s.getQueryBuilder().
		Select("connectednodeid").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID, "deleteat": 0}).
		Suffix("FOR UPDATE")
	if err := tx.GetBuilder(&connectedNodeID, lockQuery); err != nil {
		if err == sql.ErrNoRows {
			return false, nil
		}
		return false, errors.Wrapf(err, "failed to lock AgentEnvironment id=%s for ownership check", envID)
	}
	if requireNodeMatch {
		return connectedNodeID == expectedNodeID, nil
	}
	if expectedNodeID != "" && connectedNodeID != "" && connectedNodeID != expectedNodeID {
		return false, nil
	}
	return true, nil
}

// lockEnvAndThreadShareTx enforces the global canonical PostgreSQL lock hierarchy:
// AgentEnvironments (FOR SHARE) -> AgentThreads (FOR SHARE) -> AgentRuns -> AgentRuntimeRequests.
// It resolves the thread's EnvironmentId first, locks AgentEnvironments FOR SHARE (returning its
// committed ConnectedNodeId and UpdateAt revision), then locks AgentThreads FOR SHARE and
// revalidates EnvironmentId under lock (Major #1 & #3).
func (s *SqlAgentHarnessStore) lockEnvAndThreadShareTx(tx *sqlxTxWrapper, threadID string, requireUnarchived bool, opName string) (string, string, int64, error) {
	if threadID == "" {
		return "", "", 0, store.NewErrNotFound("AgentThread", threadID)
	}
	var envID string
	lookupQuery := s.getQueryBuilder().
		Select("environmentid").
		From(agentThreadsTable).
		Where(sq.Eq{"id": threadID, "deleteat": 0})
	if err := tx.GetBuilder(&envID, lookupQuery); err != nil {
		if err == sql.ErrNoRows {
			return "", "", 0, store.NewErrNotFound("AgentThread", threadID)
		}
		return "", "", 0, errors.Wrapf(err, "failed to look up AgentThread environment id=%s on %s", threadID, opName)
	}

	var lockedEnv struct {
		Id              string `db:"id"`
		ConnectedNodeId string `db:"connectednodeid"`
		UpdateAt        int64  `db:"updateat"`
	}
	if envID != "" {
		lockEnvQuery := s.getQueryBuilder().
			Select("id", "connectednodeid", "updateat").
			From(agentEnvironmentsTable).
			Where(sq.Eq{"id": envID, "deleteat": 0}).
			Suffix("FOR SHARE")
		if envErr := tx.GetBuilder(&lockedEnv, lockEnvQuery); envErr != nil {
			if envErr == sql.ErrNoRows {
				return "", "", 0, store.NewErrNotFound("AgentEnvironment", envID)
			}
			return "", "", 0, errors.Wrapf(envErr, "failed to lock parent AgentEnvironment id=%s on %s", envID, opName)
		}
	}

	lockThreadQuery := s.getQueryBuilder().
		Select("id", "environmentid", "archivedat").
		From(agentThreadsTable).
		Where(sq.Eq{"id": threadID, "deleteat": 0}).
		Suffix("FOR SHARE")
	var lockedThread struct {
		Id            string `db:"id"`
		EnvironmentId string `db:"environmentid"`
		ArchivedAt    int64  `db:"archivedat"`
	}
	if err := tx.GetBuilder(&lockedThread, lockThreadQuery); err != nil {
		if err == sql.ErrNoRows {
			return "", "", 0, store.NewErrNotFound("AgentThread", threadID)
		}
		return "", "", 0, errors.Wrapf(err, "failed to lock parent AgentThread id=%s on %s", threadID, opName)
	}
	if lockedThread.EnvironmentId != envID {
		return "", "", 0, store.NewErrConflict("AgentThread", errors.New("thread environment changed concurrently"), "id="+threadID)
	}
	if requireUnarchived && lockedThread.ArchivedAt != 0 {
		return "", "", 0, store.ErrAgentThreadArchived
	}
	return lockedThread.EnvironmentId, lockedEnv.ConnectedNodeId, lockedEnv.UpdateAt, nil
}

func (s *SqlAgentHarnessStore) InterruptRunIfEnvNodeMatches(
	rctx request.CTX,
	runID string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (bool, error) {
	if runID == "" || envID == "" {
		return false, nil
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return false, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Lock agentenvironments row FIRST (FOR UPDATE) so concurrent ownership transfers serialize
	// strictly under PostgreSQL Read Committed instead of observing a pre-wait MVCC snapshot.
	owned, err := s.lockAndVerifyEnvNodeTx(tx, envID, expectedNodeID, requireNodeMatch)
	if err != nil {
		return false, err
	}
	if !owned {
		return false, nil
	}

	query := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage).
		Set("completedat", completedAt).
		Where(sq.And{
			sq.Eq{
				"id":     runID,
				"status": executingAgentRunStatuses,
			},
			sq.Expr(
				"EXISTS (SELECT 1 FROM "+agentThreadsTable+" t WHERE t.id = "+agentRunsTable+".agentthreadid AND t.environmentid = ?)",
				envID,
			),
		})

	res, err := tx.ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to interrupt AgentRun id=%s for env=%s", runID, envID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on InterruptRunIfEnvNodeMatches")
	}
	if n == 0 {
		return false, nil
	}

	// Atomically expire BOTH pending AND undelivered claimed runtime requests for this orphaned
	// run inside the same transaction so pending/replay-claimed approvals can never be stranded on
	// a terminal run (Major #3).
	expireQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusExpired)).
		Set("response", "{}").
		Set("resolvedat", completedAt).
		Where(sq.And{
			sq.Eq{"runid": runID},
			sq.Or{
				sq.Eq{"status": string(model.AgentRuntimeRequestStatusPending)},
				sq.Expr("COALESCE(response->'" + runtimeRequestDeliveryMetaKey + "'->>'state', '') <> ''"),
			},
		})
	if _, err = tx.ExecBuilder(expireQuery); err != nil {
		return false, errors.Wrapf(err, "failed to expire pending/undelivered requests for orphaned run id=%s", runID)
	}

	if err = tx.Commit(); err != nil {
		return false, errors.Wrap(err, "commit_transaction")
	}
	return true, nil
}

func (s *SqlAgentHarnessStore) ListRunsPendingPostFinalization(rctx request.CTX, errorCode string, afterCompletedAt int64, afterID string, limit int) ([]*model.AgentRun, error) {
	if errorCode == "" {
		return []*model.AgentRun{}, nil
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	var codeFilter sq.Sqlizer
	if errorCode == model.LegacyOrphanPostPendingErrorCode || errorCode == model.AgentRunPostRepairMarkerPrefix || strings.HasPrefix(errorCode, model.AgentRunPostRepairMarkerPrefix) {
		// Use left(errorcode, len) = prefix instead of LIKE so '_' in '__bm_post_repair:' is
		// NEVER treated as a SQL single-character wildcard (Minor #9).
		codeFilter = sq.Expr(
			"(errorcode = ? OR left(errorcode, ?) = ?)",
			model.LegacyOrphanPostPendingErrorCode,
			len(model.AgentRunPostRepairMarkerPrefix),
			model.AgentRunPostRepairMarkerPrefix,
		)
	} else {
		codeFilter = sq.Eq{"errorcode": errorCode}
	}
	where := sq.And{
		sq.Eq{"status": string(model.AgentRunStatusInterrupted)},
		codeFilter,
	}
	if afterID != "" {
		where = append(where, sq.Expr("(completedat > ? OR (completedat = ? AND id > ?))", afterCompletedAt, afterCompletedAt, afterID))
	}
	query := s.runSelectBuilder().
		Where(where).
		OrderBy("completedat ASC", "id ASC").
		Limit(uint64(limit))

	var rows []agentRunRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentRuns pending post finalization errorcode=%s", errorCode)
	}
	runs := make([]*model.AgentRun, 0, len(rows))
	for i := range rows {
		r, err := rows[i].toModel()
		if err != nil {
			return nil, err
		}
		runs = append(runs, r)
	}
	return runs, nil
}

func (s *SqlAgentHarnessStore) FinalizeOrphanPostPersisted(rctx request.CTX, runID string, fromErrorCode string, toErrorCode string) (bool, error) {
	if runID == "" || fromErrorCode == "" {
		return false, nil
	}
	if utf8.RuneCountInString(toErrorCode) > model.AgentRunErrorCodeMaxRunes {
		return false, store.NewErrInvalidInput("AgentRun", "ErrorCode", toErrorCode)
	}
	// Exact raw marker equality CAS (no LIKE wildcard matching) (Minor #9).
	query := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("errorcode", toErrorCode).
		Where(sq.Eq{
			"id":        runID,
			"status":    string(model.AgentRunStatusInterrupted),
			"errorcode": fromErrorCode,
		})
	res, err := s.GetMaster().ExecBuilderCtx(rctx.Context(), query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to finalize orphan post marker for run=%s", runID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on FinalizeOrphanPostPersisted")
	}
	return n > 0, nil
}

func (s *SqlAgentHarnessStore) interruptRunsForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	statuses []string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (int64, error) {
	if envID == "" || expectedNodeID == "" {
		return 0, nil
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return 0, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	return s.interruptRunsForNodeT(s.GetMaster(), envID, expectedNodeID, statuses, errorCode, errorMessage, completedAt)
}

// interruptRunsForNodeT holds the SQL of interruptRunsForNode so it can run on the master
// handle or inside a transaction (ReclaimStaleEnvironment). Callers validate inputs.
func (s *SqlAgentHarnessStore) interruptRunsForNodeT(
	db sqlxExecutor,
	envID string,
	expectedNodeID string,
	statuses []string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (int64, error) {
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("t.id").
		From(agentThreadsTable + " t").
		Join(agentEnvironmentsTable + " e ON e.id = t.environmentid").
		Where(sq.Eq{
			"t.environmentid":   envID,
			"e.connectednodeid": expectedNodeID,
		}).
		ToSql()
	if err != nil {
		return 0, errors.Wrap(err, "failed to build fenced thread subquery for interruptRunsForNode")
	}

	query := s.getQueryBuilder().
		Update(agentRunsTable).
		Set("status", string(model.AgentRunStatusInterrupted)).
		Set("errorcode", errorCode).
		Set("errormessage", errorMessage).
		Set("completedat", completedAt).
		Where(sq.Eq{"status": statuses}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))

	res, err := db.ExecBuilder(query)
	if err != nil {
		return 0, errors.Wrapf(err, "failed to interrupt AgentRuns for env=%s node=%s", envID, expectedNodeID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, errors.Wrap(err, "failed to read RowsAffected on interruptRunsForNode")
	}
	return n, nil
}

// --- TurnItems ---

func (s *SqlAgentHarnessStore) UpsertTurnItem(rctx request.CTX, item *model.AgentTurnItem) (*model.AgentTurnItem, error) {
	item = item.Clone()
	item.PreSave()
	if err := item.IsValid(); err != nil {
		return nil, err
	}

	// Scope ID-based upserts to the same runid and preserve any existing non-empty nativeitemid
	// and earlier payload fields (such as tool arguments emitted at start) when merging JSON objects.
	mergedPayloadExpr := `CASE
			WHEN jsonb_typeof(agentturnitems.payload) = 'object' AND jsonb_typeof(EXCLUDED.payload) = 'object'
			THEN agentturnitems.payload || EXCLUDED.payload
			ELSE EXCLUDED.payload
		END`

	conflictClause := `ON CONFLICT (id) DO UPDATE SET
		ordinal = EXCLUDED.ordinal,
		nativeitemid = COALESCE(NULLIF(agentturnitems.nativeitemid, ''), EXCLUDED.nativeitemid),
		kind = EXCLUDED.kind,
		status = EXCLUDED.status,
		title = EXCLUDED.title,
		payload = ` + mergedPayloadExpr + `,
		updateat = EXCLUDED.updateat
		WHERE agentturnitems.runid = EXCLUDED.runid
		RETURNING id, nativeitemid, createat, updateat`

	if item.NativeItemId != "" {
		conflictClause = `ON CONFLICT (runid, nativeitemid) WHERE nativeitemid <> '' DO UPDATE SET
			ordinal = EXCLUDED.ordinal,
			kind = EXCLUDED.kind,
			status = EXCLUDED.status,
			title = EXCLUDED.title,
			payload = ` + mergedPayloadExpr + `,
			updateat = EXCLUDED.updateat
			RETURNING id, nativeitemid, createat, updateat`
	}

	sqlStr, args, err := s.getQueryBuilder().
		Insert(agentTurnItemsTable).
		Columns(
			"id",
			"runid",
			"ordinal",
			"nativeitemid",
			"kind",
			"status",
			"title",
			"payload",
			"createat",
			"updateat",
		).
		Values(
			item.Id,
			item.RunId,
			item.Ordinal,
			item.NativeItemId,
			string(item.Kind),
			string(item.Status),
			item.Title,
			jsonBytesOrDefault(item.Payload, "{}"),
			item.CreateAt,
			item.UpdateAt,
		).
		Suffix(conflictClause).
		ToSql()
	if err != nil {
		return nil, errors.Wrap(err, "failed to build UpsertTurnItem sql")
	}

	var returned struct {
		Id           string `db:"id"`
		NativeItemId string `db:"nativeitemid"`
		CreateAt     int64  `db:"createat"`
		UpdateAt     int64  `db:"updateat"`
	}
	if err := s.GetMaster().Get(&returned, sqlStr, args...); err != nil {
		if item.NativeItemId != "" && IsUniqueConstraintError(err, []string{"agentturnitems_pkey"}) {
			// Same-run item previously inserted with empty NativeItemId may now be acquiring its first NativeItemId.
			updateSQL, updateArgs, buildErr := s.getQueryBuilder().
				Update(agentTurnItemsTable).
				Set("ordinal", item.Ordinal).
				Set("nativeitemid", sq.Expr("COALESCE(NULLIF(nativeitemid, ''), ?)", item.NativeItemId)).
				Set("kind", string(item.Kind)).
				Set("status", string(item.Status)).
				Set("title", item.Title).
				Set("payload", jsonBytesOrDefault(item.Payload, "{}")).
				Set("updateat", item.UpdateAt).
				Where(sq.Eq{"id": item.Id, "runid": item.RunId}).
				Suffix("RETURNING id, nativeitemid, createat, updateat").
				ToSql()
			if buildErr != nil {
				return nil, errors.Wrap(buildErr, "failed to build UpsertTurnItem fallback update sql")
			}
			if updErr := s.GetMaster().Get(&returned, updateSQL, updateArgs...); updErr != nil {
				if updErr == sql.ErrNoRows {
					return nil, store.NewErrConflict("AgentTurnItem", errors.New("turn item id belongs to another run"), "id="+item.Id+" run_id="+item.RunId)
				}
				if IsUniqueConstraintError(updErr, []string{"idx_agentturnitems_run_native"}) {
					return nil, store.NewErrConflict("AgentTurnItem", errors.New("native item id already bound to another turn item"), "run_id="+item.RunId+" native_item_id="+item.NativeItemId)
				}
				return nil, errors.Wrapf(updErr, "failed to update existing AgentTurnItem id=%s run_id=%s", item.Id, item.RunId)
			}
		} else if err == sql.ErrNoRows || IsUniqueConstraintError(err, []string{"agentturnitems_pkey"}) {
			return nil, store.NewErrConflict("AgentTurnItem", errors.New("turn item id belongs to another run"), "id="+item.Id+" run_id="+item.RunId)
		} else {
			return nil, errors.Wrapf(err, "failed to upsert AgentTurnItem run_id=%s", item.RunId)
		}
	}
	item.Id = returned.Id
	item.NativeItemId = returned.NativeItemId
	item.CreateAt = returned.CreateAt
	item.UpdateAt = returned.UpdateAt

	return item, nil
}

func (s *SqlAgentHarnessStore) ListTurnItemsByRun(rctx request.CTX, runID string) ([]*model.AgentTurnItem, error) {
	query := s.getQueryBuilder().
		Select(
			"id",
			"runid",
			"ordinal",
			"nativeitemid",
			"kind",
			"status",
			"title",
			"payload",
			"createat",
			"updateat",
		).
		From(agentTurnItemsTable).
		Where(sq.Eq{"runid": runID}).
		OrderBy("ordinal ASC", "createat ASC", "id ASC")

	var rows []agentTurnItemRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentTurnItems for run=%s", runID)
	}

	items := make([]*model.AgentTurnItem, 0, len(rows))
	for i := range rows {
		items = append(items, rows[i].toModel())
	}
	return items, nil
}

// --- RuntimeRequests ---

func (s *SqlAgentHarnessStore) runtimeRequestSelectBuilder() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"runid",
			"agentthreadid",
			"nativerequestid",
			"kind",
			"status",
			"payload",
			"response",
			"createat",
			"resolvedat",
		).
		From(agentRuntimeRequestsTable)
}

func (s *SqlAgentHarnessStore) SaveRuntimeRequest(rctx request.CTX, req *model.AgentRuntimeRequest) (*model.AgentRuntimeRequest, error) {
	req = req.Clone()
	req.PreSave()
	if err := req.IsValid(); err != nil {
		return nil, err
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Enforce global canonical lock order: AgentEnvironments (FOR SHARE) -> AgentThreads (FOR SHARE)
	// before checking run activity and inserting the pending request (Major #1).
	if _, _, _, err = s.lockEnvAndThreadShareTx(tx, req.AgentThreadId, false, "SaveRuntimeRequest"); err != nil {
		return nil, err
	}

	// Reject pending requests for runs that have already terminated (e.g. interrupted by
	// ReclaimStaleEnvironment while a runner's request.opened event was paused in flight).
	if req.Status == model.AgentRuntimeRequestStatusPending && req.RunId != "" {
		runStatusQuery := s.getQueryBuilder().
			Select("status").
			From(agentRunsTable).
			Where(sq.Eq{"id": req.RunId, "agentthreadid": req.AgentThreadId})
		var runStatus string
		if runErr := tx.GetBuilder(&runStatus, runStatusQuery); runErr != nil {
			if runErr != sql.ErrNoRows {
				err = errors.Wrapf(runErr, "failed to check AgentRun status id=%s on SaveRuntimeRequest", req.RunId)
				return nil, err
			}
		} else if model.AgentRunStatus(runStatus).IsTerminal() {
			err = store.NewErrConflict("AgentRuntimeRequest", nil, fmt.Sprintf("run %s is already %s", req.RunId, runStatus))
			return nil, err
		}
	}

	query := s.getQueryBuilder().
		Insert(agentRuntimeRequestsTable).
		Columns(
			"id",
			"runid",
			"agentthreadid",
			"nativerequestid",
			"kind",
			"status",
			"payload",
			"response",
			"createat",
			"resolvedat",
		).
		Values(
			req.Id,
			req.RunId,
			req.AgentThreadId,
			req.NativeRequestId,
			string(req.Kind),
			string(req.Status),
			jsonBytesOrDefault(req.Payload, "{}"),
			jsonBytesOrDefault(req.Response, "{}"),
			req.CreateAt,
			req.ResolvedAt,
		)

	// Idempotent deduplication for replayed request.opened events after dropped ACK.
	if req.NativeRequestId != "" {
		query = query.Suffix(`ON CONFLICT (runid, nativerequestid) WHERE nativerequestid <> '' DO NOTHING`)
	}

	res, err := tx.ExecBuilder(query)
	if err != nil {
		return nil, errors.Wrap(err, "failed to save AgentRuntimeRequest")
	}

	if req.NativeRequestId != "" {
		n, rowsErr := res.RowsAffected()
		if rowsErr != nil {
			err = errors.Wrap(rowsErr, "failed to read RowsAffected on SaveRuntimeRequest")
			return nil, err
		}
		if n == 0 {
			existingQuery := s.runtimeRequestSelectBuilder().Where(sq.Eq{
				"runid":           req.RunId,
				"nativerequestid": req.NativeRequestId,
			})
			var existingRow agentRuntimeRequestRow
			if err = tx.GetBuilder(&existingRow, existingQuery); err != nil {
				return nil, errors.Wrapf(err, "failed to load existing AgentRuntimeRequest run_id=%s native_request_id=%s", req.RunId, req.NativeRequestId)
			}
			if err = tx.Commit(); err != nil {
				return nil, errors.Wrap(err, "commit_transaction")
			}
			return existingRow.toModel(), nil
		}
	}

	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return req, nil
}

// reconcileRunWaitingStatusTx queries all currently pending requests for runID inside an active
// transaction that already holds AgentRuns FOR UPDATE, derives the authoritative active run
// waiting status (WaitingApproval > WaitingInput > Running), and updates agentruns.status if needed.
func (s *SqlAgentHarnessStore) reconcileRunWaitingStatusTx(
	tx *sqlxTxWrapper,
	runID string,
	curStatus model.AgentRunStatus,
) ([]*model.AgentRuntimeRequest, model.AgentRunStatus, error) {
	pendingQuery := s.runtimeRequestSelectBuilder().
		Where(sq.Eq{
			"runid":  runID,
			"status": string(model.AgentRuntimeRequestStatusPending),
		}).
		OrderBy("createat ASC", "id ASC")
	var pendingRows []agentRuntimeRequestRow
	if err := tx.SelectBuilder(&pendingRows, pendingQuery); err != nil {
		return nil, curStatus, errors.Wrapf(err, "failed to list pending AgentRuntimeRequests in tx run_id=%s", runID)
	}
	pendingReqs := make([]*model.AgentRuntimeRequest, 0, len(pendingRows))
	hasApproval := false
	hasUserInput := false
	for i := range pendingRows {
		m := pendingRows[i].toModel()
		pendingReqs = append(pendingReqs, m)
		if m.Kind == model.AgentRuntimeRequestKindApproval || m.Kind == model.AgentRuntimeRequestKindPlanReview {
			hasApproval = true
		} else if m.Kind == model.AgentRuntimeRequestKindUserInput {
			hasUserInput = true
		}
	}

	derivedStatus := curStatus
	switch {
	case hasApproval:
		derivedStatus = model.AgentRunStatusWaitingApproval
	case hasUserInput:
		derivedStatus = model.AgentRunStatusWaitingInput
	case curStatus == model.AgentRunStatusWaitingApproval || curStatus == model.AgentRunStatusWaitingInput:
		derivedStatus = model.AgentRunStatusRunning
	}

	if derivedStatus != curStatus && !curStatus.IsTerminal() {
		updRun := s.getQueryBuilder().
			Update(agentRunsTable).
			Set("status", string(derivedStatus)).
			Where(sq.Eq{"id": runID}).
			Where(sq.NotEq{"status": terminalAgentRunStatuses})
		if _, err := tx.ExecBuilder(updRun); err != nil {
			return nil, curStatus, errors.Wrapf(err, "failed to reconcile AgentRun status in tx run_id=%s", runID)
		}
	}
	return pendingReqs, derivedStatus, nil
}

// SaveRuntimeRequestAndReconcileRun atomically inserts/deduplicates req and reconciles the parent
// AgentRun's waiting status under AgentThreads FOR SHARE -> AgentRuns FOR UPDATE so concurrent
// HTTP approvals and request.opened events are strictly serialized in PostgreSQL (Major #2).
func (s *SqlAgentHarnessStore) SaveRuntimeRequestAndReconcileRun(rctx request.CTX, req *model.AgentRuntimeRequest) (*model.RuntimeRequestReconcileResult, error) {
	req = req.Clone()
	req.PreSave()
	if err := req.IsValid(); err != nil {
		return nil, err
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Strict global lock hierarchy: AgentEnvironments (FOR SHARE) -> AgentThreads (FOR SHARE) ->
	// AgentRuns (FOR UPDATE) -> AgentRuntimeRequests (Major #1).
	if _, _, _, err = s.lockEnvAndThreadShareTx(tx, req.AgentThreadId, false, "SaveRuntimeRequestAndReconcileRun"); err != nil {
		return nil, err
	}

	var rawRunStatus string
	runStatusQuery := s.getQueryBuilder().
		Select("status").
		From(agentRunsTable).
		Where(sq.Eq{"id": req.RunId, "agentthreadid": req.AgentThreadId}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&rawRunStatus, runStatusQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentRun", req.RunId)
			return nil, err
		}
		return nil, errors.Wrapf(err, "failed to lock AgentRun id=%s on SaveRuntimeRequestAndReconcileRun", req.RunId)
	}
	curRunStatus := model.AgentRunStatus(rawRunStatus)
	if curRunStatus.IsTerminal() {
		err = store.NewErrConflict("AgentRuntimeRequest", nil, fmt.Sprintf("run %s is already %s", req.RunId, rawRunStatus))
		return nil, err
	}

	insertQuery := s.getQueryBuilder().
		Insert(agentRuntimeRequestsTable).
		Columns(
			"id",
			"runid",
			"agentthreadid",
			"nativerequestid",
			"kind",
			"status",
			"payload",
			"response",
			"createat",
			"resolvedat",
		).
		Values(
			req.Id,
			req.RunId,
			req.AgentThreadId,
			req.NativeRequestId,
			string(req.Kind),
			string(req.Status),
			jsonBytesOrDefault(req.Payload, "{}"),
			jsonBytesOrDefault(req.Response, "{}"),
			req.CreateAt,
			req.ResolvedAt,
		)
	if req.NativeRequestId != "" {
		insertQuery = insertQuery.Suffix(`ON CONFLICT (runid, nativerequestid) WHERE nativerequestid <> '' DO NOTHING`)
	}
	res, err := tx.ExecBuilder(insertQuery)
	if err != nil {
		return nil, errors.Wrap(err, "failed to save AgentRuntimeRequest in reconcile tx")
	}

	savedReq := req
	if req.NativeRequestId != "" {
		n, rowsErr := res.RowsAffected()
		if rowsErr != nil {
			err = errors.Wrap(rowsErr, "failed to read RowsAffected on SaveRuntimeRequestAndReconcileRun")
			return nil, err
		}
		if n == 0 {
			existingQuery := s.runtimeRequestSelectBuilder().Where(sq.Eq{
				"runid":           req.RunId,
				"nativerequestid": req.NativeRequestId,
			})
			var existingRow agentRuntimeRequestRow
			if err = tx.GetBuilder(&existingRow, existingQuery); err != nil {
				return nil, errors.Wrapf(err, "failed to load existing AgentRuntimeRequest run_id=%s native_request_id=%s", req.RunId, req.NativeRequestId)
			}
			savedReq = existingRow.toModel()
		}
	}

	pendingReqs, derivedStatus, err := s.reconcileRunWaitingStatusTx(tx, req.RunId, curRunStatus)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return &model.RuntimeRequestReconcileResult{
		Request:          savedReq,
		RemainingPending: pendingReqs,
		DerivedRunStatus: derivedStatus,
	}, nil
}

// ExpireRuntimeRequestAndReconcileRun atomically expires a matching request (idempotent on replay
// if already expired) and reconciles AgentRuns.Status under AgentRuns FOR UPDATE so concurrent
// HTTP approvals and request.expired events are strictly serialized in PostgreSQL (Major #2).
func (s *SqlAgentHarnessStore) ExpireRuntimeRequestAndReconcileRun(
	rctx request.CTX,
	runID string,
	requestID string,
	nativeRequestID string,
	resolvedAt int64,
) (*model.RuntimeRequestReconcileResult, error) {
	if runID == "" || (requestID == "" && nativeRequestID == "") {
		return &model.RuntimeRequestReconcileResult{}, nil
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	var rawRunStatus string
	runStatusQuery := s.getQueryBuilder().
		Select("status").
		From(agentRunsTable).
		Where(sq.Eq{"id": runID}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&rawRunStatus, runStatusQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentRun", runID)
			return nil, err
		}
		return nil, errors.Wrapf(err, "failed to lock AgentRun id=%s on ExpireRuntimeRequestAndReconcileRun", runID)
	}
	curRunStatus := model.AgentRunStatus(rawRunStatus)
	if curRunStatus.IsTerminal() {
		return &model.RuntimeRequestReconcileResult{RunIsTerminal: true, DerivedRunStatus: curRunStatus}, nil
	}

	var matchCond sq.Sqlizer
	switch {
	case requestID != "" && nativeRequestID != "":
		matchCond = sq.Or{sq.Eq{"id": requestID}, sq.Eq{"nativerequestid": nativeRequestID}}
	case requestID != "":
		matchCond = sq.Eq{"id": requestID}
	default:
		matchCond = sq.Eq{"nativerequestid": nativeRequestID}
	}
	reqQuery := s.runtimeRequestSelectBuilder().
		Where(sq.And{sq.Eq{"runid": runID}, matchCond}).
		OrderBy("createat ASC", "id ASC").
		Suffix("FOR UPDATE")
	var matchedRows []agentRuntimeRequestRow
	if err = tx.SelectBuilder(&matchedRows, reqQuery); err != nil {
		return nil, errors.Wrapf(err, "failed to load AgentRuntimeRequest for expiry run_id=%s", runID)
	}
	var targetReq *model.AgentRuntimeRequest
	for i := range matchedRows {
		m := matchedRows[i].toModel()
		if m.Status == model.AgentRuntimeRequestStatusPending {
			updReq := s.getQueryBuilder().
				Update(agentRuntimeRequestsTable).
				Set("status", string(model.AgentRuntimeRequestStatusExpired)).
				Set("response", "{}").
				Set("resolvedat", resolvedAt).
				Where(sq.Eq{
					"id":     m.Id,
					"status": string(model.AgentRuntimeRequestStatusPending),
				})
			if _, err = tx.ExecBuilder(updReq); err != nil {
				return nil, errors.Wrapf(err, "failed to expire AgentRuntimeRequest id=%s in tx", m.Id)
			}
			m.Status = model.AgentRuntimeRequestStatusExpired
			m.Response = json.RawMessage(`{}`)
			m.ResolvedAt = resolvedAt
			targetReq = m
		} else if m.Status == model.AgentRuntimeRequestStatusExpired && targetReq == nil {
			targetReq = m
		}
	}

	pendingReqs, derivedStatus, err := s.reconcileRunWaitingStatusTx(tx, runID, curRunStatus)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return &model.RuntimeRequestReconcileResult{
		Request:          targetReq,
		RemainingPending: pendingReqs,
		DerivedRunStatus: derivedStatus,
	}, nil
}

func (s *SqlAgentHarnessStore) GetRuntimeRequest(rctx request.CTX, id string) (*model.AgentRuntimeRequest, error) {
	query := s.runtimeRequestSelectBuilder().Where(sq.Eq{"id": id})
	var row agentRuntimeRequestRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentRuntimeRequest", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentRuntimeRequest id=%s", id)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) ListPendingRequestsByThread(rctx request.CTX, agentThreadID string) ([]*model.AgentRuntimeRequest, error) {
	query := s.runtimeRequestSelectBuilder().
		Where(sq.Eq{
			"agentthreadid": agentThreadID,
			"status":        string(model.AgentRuntimeRequestStatusPending),
		}).
		OrderBy("createat ASC", "id ASC")

	var rows []agentRuntimeRequestRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list pending AgentRuntimeRequests for thread=%s", agentThreadID)
	}

	reqs := make([]*model.AgentRuntimeRequest, 0, len(rows))
	for i := range rows {
		reqs = append(reqs, rows[i].toModel())
	}
	return reqs, nil
}

func (s *SqlAgentHarnessStore) ListRequestsByRun(rctx request.CTX, runID string) ([]*model.AgentRuntimeRequest, error) {
	query := s.runtimeRequestSelectBuilder().
		Where(sq.Eq{"runid": runID}).
		OrderBy("createat ASC", "id ASC")

	var rows []agentRuntimeRequestRow
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentRuntimeRequests for run=%s", runID)
	}

	reqs := make([]*model.AgentRuntimeRequest, 0, len(rows))
	for i := range rows {
		reqs = append(reqs, rows[i].toModel())
	}
	return reqs, nil
}

func (s *SqlAgentHarnessStore) ResolveRuntimeRequest(
	rctx request.CTX,
	id string,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
	resolvedAt int64,
) error {
	if !status.IsValid() || status == model.AgentRuntimeRequestStatusPending {
		return store.NewErrInvalidInput("AgentRuntimeRequest", "Status", string(status))
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(status)).
		Set("response", jsonBytesOrDefault(response, "{}")).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{
			"id":     id,
			"status": string(model.AgentRuntimeRequestStatusPending),
		})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to resolve AgentRuntimeRequest id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on ResolveRuntimeRequest")
	}
	if n > 0 {
		return nil
	}

	// Distinguish not-found from already-resolved conflict.
	var existingStatus string
	checkQuery := s.getQueryBuilder().
		Select("status").
		From(agentRuntimeRequestsTable).
		Where(sq.Eq{"id": id})
	if err := s.GetMaster().GetBuilder(&existingStatus, checkQuery); err != nil {
		if err == sql.ErrNoRows {
			return store.NewErrNotFound("AgentRuntimeRequest", id)
		}
		return errors.Wrapf(err, "failed to check AgentRuntimeRequest existence id=%s", id)
	}

	return store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+id+" status="+existingStatus)
}

func (s *SqlAgentHarnessStore) ResolveRuntimeRequestIfEnvNodeMatches(
	rctx request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
	claimToken string,
	resolvedAt int64,
) (bool, error) {
	if !status.IsValid() || status == model.AgentRuntimeRequestStatusPending {
		return false, store.NewErrInvalidInput("AgentRuntimeRequest", "Status", string(status))
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	if claimToken == "" {
		claimToken = model.NewId()
	}
	storedResponse, err := wrapRuntimeRequestResponseWithDelivery(response, model.RuntimeRequestDeliveryPending, claimToken)
	if err != nil {
		return false, errors.Wrap(err, "failed to encode delivery metadata for AgentRuntimeRequest")
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Serialize against concurrent ownership transfers via FOR UPDATE on agentenvironments.
	owned, err := s.lockAndVerifyEnvNodeTx(tx, envID, expectedNodeID, requireNodeMatch)
	if err != nil {
		return false, err
	}
	if !owned {
		return false, nil
	}

	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(status)).
		Set("response", storedResponse).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{
			"id":     id,
			"status": string(model.AgentRuntimeRequestStatusPending),
		})

	res, err := tx.ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to resolve AgentRuntimeRequest id=%s for env=%s", id, envID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on ResolveRuntimeRequestIfEnvNodeMatches")
	}
	if n > 0 {
		if err = tx.Commit(); err != nil {
			return false, errors.Wrap(err, "commit_transaction")
		}
		return true, nil
	}

	// Distinguish not-found from already-resolved conflict.
	var existingStatus string
	checkQuery := s.getQueryBuilder().
		Select("status").
		From(agentRuntimeRequestsTable).
		Where(sq.Eq{"id": id})
	if err = tx.GetBuilder(&existingStatus, checkQuery); err != nil {
		if err == sql.ErrNoRows {
			return false, store.NewErrNotFound("AgentRuntimeRequest", id)
		}
		return false, errors.Wrapf(err, "failed to check AgentRuntimeRequest existence id=%s", id)
	}
	if existingStatus == string(model.AgentRuntimeRequestStatusPending) {
		return false, nil
	}
	return false, store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+id+" status="+existingStatus)
}

func (s *SqlAgentHarnessStore) ClaimResolvedRuntimeRequestReplay(
	rctx request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	expectedStatus model.AgentRuntimeRequestStatus,
	expectedResponse json.RawMessage,
	expectedResolvedAt int64,
	expectedClaimToken string,
	nextClaimToken string,
	nextResolvedAt int64,
) (bool, error) {
	if id == "" || !expectedStatus.IsValid() || expectedStatus == model.AgentRuntimeRequestStatusPending || expectedResolvedAt <= 0 || expectedClaimToken == "" {
		return false, nil
	}
	if nextClaimToken == "" {
		nextClaimToken = model.NewId()
	}
	if nextResolvedAt <= expectedResolvedAt {
		nextResolvedAt = expectedResolvedAt + 1
	}
	expectedClean := jsonBytesOrDefault(expectedResponse, "{}")
	nextStored, err := wrapRuntimeRequestResponseWithDelivery(json.RawMessage(expectedClean), model.RuntimeRequestDeliveryReplayClaimed, nextClaimToken)
	if err != nil {
		return false, errors.Wrap(err, "failed to encode replay delivery metadata for AgentRuntimeRequest")
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	owned, err := s.lockAndVerifyEnvNodeTx(tx, envID, expectedNodeID, requireNodeMatch)
	if err != nil {
		return false, err
	}
	if !owned {
		return false, nil
	}

	// Compare status, resolvedat, non-reusable claim_token, undelivered delivery state, AND exact
	// canonical response payload (jsonb equality) so same-millisecond ABA (e.g., acceptForSession
	// rolled back and retried as accept within the same ms) can NEVER match or replay stale payloads.
	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("response", nextStored).
		Set("resolvedat", nextResolvedAt).
		Where(sq.And{
			sq.Eq{
				"id":         id,
				"status":     string(expectedStatus),
				"resolvedat": expectedResolvedAt,
			},
			sq.Expr(
				"(response->'"+runtimeRequestDeliveryMetaKey+"'->>'state') IN (?, ?)",
				model.RuntimeRequestDeliveryPending,
				model.RuntimeRequestDeliveryReplayClaimed,
			),
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
				expectedClaimToken,
			),
			sq.Expr(
				"CASE WHEN (response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value') IS NOT NULL THEN response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value' ELSE response - '"+runtimeRequestDeliveryMetaKey+"' END = ?::jsonb",
				expectedClean,
			),
		})

	res, err := tx.ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to claim replay for AgentRuntimeRequest id=%s env=%s", id, envID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on ClaimResolvedRuntimeRequestReplay")
	}
	if n == 0 {
		return false, nil
	}
	if err = tx.Commit(); err != nil {
		return false, errors.Wrap(err, "commit_transaction")
	}
	return true, nil
}

func (s *SqlAgentHarnessStore) MarkRuntimeRequestDelivered(
	rctx request.CTX,
	id string,
	expectedStatus model.AgentRuntimeRequestStatus,
	expectedClaimToken string,
) (bool, error) {
	if id == "" || !expectedStatus.IsValid() || expectedStatus == model.AgentRuntimeRequestStatusPending || expectedClaimToken == "" {
		return false, nil
	}

	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("response", sq.Expr(
			"CASE WHEN (response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value') IS NOT NULL THEN response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value' ELSE response - '"+runtimeRequestDeliveryMetaKey+"' END",
		)).
		Where(sq.And{
			sq.Eq{
				"id":     id,
				"status": string(expectedStatus),
			},
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
				expectedClaimToken,
			),
		})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to mark AgentRuntimeRequest id=%s delivered", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on MarkRuntimeRequestDelivered")
	}
	return n > 0, nil
}

const (
	fencedDeliveryLockTimeout             = 1 * time.Second
	fencedDeliveryWriteTimeout            = 2 * time.Second
	fencedDeliveryConfirmTimeout          = 2 * time.Second
	fencedDeliveryConfirmHeadroom         = 500 * time.Millisecond
	fencedDeliveryMinRemainingWriteBudget = 250 * time.Millisecond
	fencedApprovalPublishTimeout          = 500 * time.Millisecond
)

// ConfirmRuntimeRequestDeliveryFenced serializes bounded runner socket delivery, delivery-marker
// confirmation, sibling approval promotion, AgentRuns status reconciliation, and optional
// acceptForSession thread-mode promotion inside ONE PostgreSQL transaction under strict lock order:
// AgentEnvironments -> AgentThreads -> AgentRuns -> AgentRuntimeRequests.
//
// The transaction itself is opened on context.Background() (no background deadline watcher) so
// Go's database/sql NEVER rolls back asynchronously and releases the FOR UPDATE lock while
// deliverFn is executing; each phase (lock acquisition, deliverFn write, post-write confirmation)
// is bounded separately and tx rollback/commit runs strictly AFTER deliverFn returns (Major #1 & #7).
func (s *SqlAgentHarnessStore) ConfirmRuntimeRequestDeliveryFenced(
	rctx request.CTX,
	opts model.ConfirmRuntimeRequestDeliveryOptions,
	deliverFn func(ctx context.Context) error,
) (*model.RuntimeRequestDeliveryResult, error) {
	if opts.EnvID == "" || opts.RequestID == "" || !opts.ExpectedStatus.IsValid() || opts.ExpectedStatus == model.AgentRuntimeRequestStatusPending || opts.ExpectedClaimToken == "" || deliverFn == nil {
		return &model.RuntimeRequestDeliveryResult{}, nil
	}

	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
	}
	if err := parentCtx.Err(); err != nil {
		return nil, err
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = fencedDeliveryWriteTimeout
		if parentDL, ok := parentCtx.Deadline(); ok {
			if time.Until(parentDL.Add(-fencedDeliveryConfirmHeadroom)) < fencedDeliveryMinRemainingWriteBudget {
				return nil, context.DeadlineExceeded
			}
		}
	}

	lockTimeout := opts.LockTimeout
	if lockTimeout <= 0 {
		lockTimeout = fencedDeliveryLockTimeout
	}
	commitTimeout := opts.CommitTimeout
	if commitTimeout <= 0 {
		commitTimeout = fencedDeliveryConfirmTimeout
	}

	// Phase 0: Acquire a dedicated master connection bounded by acquireCtx (fails fast on
	// exhausted DB pool or caller cancel), open the SQL transaction with a fence-owned
	// cancellable context with NO timer so Go's database/sql NEVER rolls back asynchronously
	// while deliverFn is executing, and keep a real TCP transport deadline active across BEGIN
	// AND all Phase 1 FOR UPDATE lock statements (Major #3).
	lockCtx, lockCancel := context.WithTimeout(parentCtx, lockTimeout)
	lockDeadline, hasLockDL := lockCtx.Deadline()
	if !hasLockDL {
		lockDeadline = time.Now().Add(lockTimeout)
	}
	txCtx, txCancel := context.WithCancel(context.Background())
	tx, closeConn, err := s.GetMaster().BeginBounded(lockCtx, txCtx, nil)
	if err != nil {
		lockCancel()
		txCancel()
		return nil, errors.Wrap(err, "begin_transaction")
	}
	poisonOnTransportErr := func(opErr error) {
		if opErr == nil {
			return
		}
		var netErr net.Error
		if errors.As(opErr, &netErr) || errors.Is(opErr, context.DeadlineExceeded) || errors.Is(opErr, os.ErrDeadlineExceeded) {
			tx.PoisonAndClose()
		}
	}
	defer func() {
		finalizeTransactionX(tx, &err)
		txCancel()
		closeConn()
	}()

	// Phase 1: Bounded lock acquisition in strict order:
	// AgentEnvironments -> AgentThreads (optional) -> AgentRuns -> AgentRuntimeRequests.
	// Real TCP net.Conn deadline stays armed through the entire lock phase so a withheld server
	// reply on any FOR UPDATE statement unblocks promptly and discards the broken socket.
	tx.SetTransportDeadline(lockDeadline)
	tx.ctx = lockCtx

	owned, err := s.lockAndVerifyEnvNodeTx(tx, opts.EnvID, opts.ExpectedNodeID, opts.RequireNodeMatch)
	if err != nil {
		poisonOnTransportErr(err)
		lockCancel()
		return nil, err
	}
	if !owned {
		tx.ClearTransportDeadline()
		lockCancel()
		return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
	}

	// Resolve threadID / runID if caller didn't supply them so we acquire parent locks BEFORE
	// locking agentruntimerequests (preserving strict lock hierarchy).
	threadID := opts.ThreadID
	runID := opts.RunID
	if threadID == "" || runID == "" {
		var meta struct {
			ThreadID string `db:"agentthreadid"`
			RunID    string `db:"runid"`
		}
		metaQuery := s.getQueryBuilder().
			Select("agentthreadid", "runid").
			From(agentRuntimeRequestsTable).
			Where(sq.Eq{"id": opts.RequestID})
		if err = tx.GetBuilder(&meta, metaQuery); err != nil {
			lockCancel()
			if err == sql.ErrNoRows {
				tx.ClearTransportDeadline()
				err = nil
				return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
			}
			poisonOnTransportErr(err)
			return nil, errors.Wrapf(err, "failed to look up AgentRuntimeRequest parents id=%s", opts.RequestID)
		}
		if threadID == "" {
			threadID = meta.ThreadID
		}
		if runID == "" {
			runID = meta.RunID
		}
	}

	if opts.PromoteThreadMode != "" && threadID != "" {
		lockThreadQuery := s.getQueryBuilder().
			Select("id").
			From(agentThreadsTable).
			Where(sq.Eq{"id": threadID, "deleteat": 0}).
			Suffix("FOR UPDATE")
		var lockedThreadID string
		if thErr := tx.GetBuilder(&lockedThreadID, lockThreadQuery); thErr != nil && thErr != sql.ErrNoRows {
			poisonOnTransportErr(thErr)
			lockCancel()
			err = errors.Wrapf(thErr, "failed to lock AgentThread for mode promotion id=%s", threadID)
			return nil, err
		}
	}

	var curRunStatus model.AgentRunStatus
	if runID != "" {
		var rawStatus string
		lockRunQuery := s.getQueryBuilder().
			Select("status").
			From(agentRunsTable).
			Where(sq.Eq{"id": runID}).
			Suffix("FOR UPDATE")
		if rErr := tx.GetBuilder(&rawStatus, lockRunQuery); rErr != nil {
			if rErr != sql.ErrNoRows {
				poisonOnTransportErr(rErr)
				lockCancel()
				err = errors.Wrapf(rErr, "failed to lock AgentRun for fenced delivery id=%s", runID)
				return nil, err
			}
		} else {
			curRunStatus = model.AgentRunStatus(rawStatus)
		}
	}

	checkQuery := s.getQueryBuilder().
		Select("id").
		From(agentRuntimeRequestsTable).
		Where(sq.And{
			sq.Eq{
				"id":     opts.RequestID,
				"status": string(opts.ExpectedStatus),
			},
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
				opts.ExpectedClaimToken,
			),
		}).
		Suffix("FOR UPDATE")
	var matchedID string
	if err = tx.GetBuilder(&matchedID, checkQuery); err != nil {
		lockCancel()
		if err == sql.ErrNoRows {
			tx.ClearTransportDeadline()
			err = nil
			return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
		}
		poisonOnTransportErr(err)
		return nil, errors.Wrapf(err, "failed to lock AgentRuntimeRequest for fenced delivery id=%s", opts.RequestID)
	}
	// Clear the transport deadline immediately after lock acquisition so deliverFn owns the
	// PostgreSQL FOR UPDATE fence with ZERO unsolicited transport timeout and ZERO async rollback!
	tx.ClearTransportDeadline()
	lockCancel()
	tx.ctx = nil

	// If the parent AgentRun is ALREADY terminal, NEVER invoke deliverFn and NEVER promote
	// RuntimeMode; retire/expire the undelivered claim atomically under lock instead (Major #3).
	if curRunStatus.IsTerminal() {
		retireDeadline := time.Now().Add(commitTimeout)
		retireCtx, retireCancel := context.WithDeadline(context.Background(), retireDeadline)
		defer retireCancel()
		tx.SetTransportDeadline(retireDeadline)
		tx.ctx = retireCtx
		retireQuery := s.getQueryBuilder().
			Update(agentRuntimeRequestsTable).
			Set("status", string(model.AgentRuntimeRequestStatusExpired)).
			Set("response", "{}").
			Set("resolvedat", model.GetMillis()).
			Where(sq.And{
				sq.Eq{
					"id":     opts.RequestID,
					"status": string(opts.ExpectedStatus),
				},
				sq.Expr(
					"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
					opts.ExpectedClaimToken,
				),
			})
		if _, err = tx.ExecBuilder(retireQuery); err != nil {
			tx.PoisonAndClose()
			return nil, errors.Wrapf(err, "failed to retire undelivered AgentRuntimeRequest id=%s on terminal run", opts.RequestID)
		}
		if commitErr := tx.CommitWithAbsoluteDeadline(retireDeadline, txCancel); commitErr != nil {
			err = errors.Wrap(commitErr, "commit_transaction")
			return nil, err
		}
		return &model.RuntimeRequestDeliveryResult{
			Confirmed:        false,
			DerivedRunStatus: curRunStatus,
		}, nil
	}

	// Re-check caller cancellation & remaining budget after lock acquisition BEFORE invoking deliverFn.
	if err = parentCtx.Err(); err != nil {
		return nil, err
	}
	if opts.WriteTimeout <= 0 {
		if parentDL, ok := parentCtx.Deadline(); ok {
			rem := time.Until(parentDL.Add(-fencedDeliveryConfirmHeadroom))
			if rem < fencedDeliveryMinRemainingWriteBudget {
				err = context.DeadlineExceeded
				return nil, err
			}
			if rem < writeTimeout {
				writeTimeout = rem
			}
		}
	}

	// Phase 2: Execute bounded synchronous socket write while holding the PostgreSQL FOR UPDATE
	// fence. Wait strictly for deliverFn to return before committing or rolling back tx!
	writeCtx, writeCancel := context.WithTimeout(parentCtx, writeTimeout)
	err = deliverFn(writeCtx)
	writeCancel()
	if err != nil {
		return nil, err
	}

	// Phase 3: Atomic confirmation + sibling promotion + AgentRuns status reconciliation +
	// optional AgentThreads runtime_mode promotion + Commit under ONE shared real TCP transport
	// deadline (cleared ONLY after Commit succeeds; poisoned & closed on any failure, Major #3).
	confirmDeadline := time.Now().Add(commitTimeout)
	confirmCtx, confirmCancel := context.WithDeadline(context.Background(), confirmDeadline)
	defer confirmCancel()
	tx.SetTransportDeadline(confirmDeadline)
	tx.ctx = confirmCtx

	updateQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("response", sq.Expr(
			"CASE WHEN (response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value') IS NOT NULL THEN response->'"+runtimeRequestDeliveryMetaKey+"'->'raw_value' ELSE response - '"+runtimeRequestDeliveryMetaKey+"' END",
		)).
		Where(sq.And{
			sq.Eq{
				"id":     opts.RequestID,
				"status": string(opts.ExpectedStatus),
			},
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
				opts.ExpectedClaimToken,
			),
		})
	res, err := tx.ExecBuilder(updateQuery)
	if err != nil {
		tx.PoisonAndClose()
		return nil, errors.Wrapf(err, "failed to confirm fenced delivery for AgentRuntimeRequest id=%s", opts.RequestID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		tx.PoisonAndClose()
		return nil, errors.Wrap(err, "failed to read RowsAffected on ConfirmRuntimeRequestDeliveryFenced")
	}
	if n == 0 {
		tx.ClearTransportDeadline()
		return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
	}

	resolvedAt := opts.ResolvedAt
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}

	var resolvedSiblings []*model.AgentRuntimeRequest
	var updatedThread *model.AgentThread
	if opts.PromoteThreadMode != "" && runID != "" {
		// Approve remaining pending sibling approval requests atomically inside the same tx.
		sibSel := s.runtimeRequestSelectBuilder().
			Where(sq.And{
				sq.Eq{
					"runid":  runID,
					"status": string(model.AgentRuntimeRequestStatusPending),
					"kind":   string(model.AgentRuntimeRequestKindApproval),
				},
				sq.NotEq{"id": opts.RequestID},
			}).
			OrderBy("createat ASC", "id ASC").
			Suffix("FOR UPDATE")
		var sibRows []agentRuntimeRequestRow
		if err = tx.SelectBuilder(&sibRows, sibSel); err != nil {
			tx.PoisonAndClose()
			return nil, errors.Wrapf(err, "failed to lock sibling approvals for acceptForSession run_id=%s", runID)
		}
		if len(sibRows) > 0 {
			sibIDs := make([]string, 0, len(sibRows))
			for i := range sibRows {
				sibIDs = append(sibIDs, sibRows[i].Id)
			}
			updSibs := s.getQueryBuilder().
				Update(agentRuntimeRequestsTable).
				Set("status", string(model.AgentRuntimeRequestStatusApproved)).
				Set("response", jsonBytesOrDefault(opts.PromoteResponse, "{}")).
				Set("resolvedat", resolvedAt).
				Where(sq.Eq{
					"id":     sibIDs,
					"status": string(model.AgentRuntimeRequestStatusPending),
				})
			if _, err = tx.ExecBuilder(updSibs); err != nil {
				tx.PoisonAndClose()
				return nil, errors.Wrapf(err, "failed to promote sibling approvals in tx run_id=%s", runID)
			}
			resolvedSiblings = make([]*model.AgentRuntimeRequest, 0, len(sibRows))
			for i := range sibRows {
				m := sibRows[i].toModel()
				m.Status = model.AgentRuntimeRequestStatusApproved
				m.Response = append(json.RawMessage(nil), opts.PromoteResponse...)
				m.ResolvedAt = resolvedAt
				resolvedSiblings = append(resolvedSiblings, m)
			}
		}

		if threadID != "" {
			updTh := s.getQueryBuilder().
				Update(agentThreadsTable).
				Set("runtimemode", string(opts.PromoteThreadMode)).
				Set("updateat", resolvedAt).
				Where(sq.And{
					sq.Eq{"id": threadID, "deleteat": 0},
					sq.NotEq{"runtimemode": string(opts.PromoteThreadMode)},
				})
			thRes, thUpdErr := tx.ExecBuilder(updTh)
			if thUpdErr != nil {
				tx.PoisonAndClose()
				err = errors.Wrapf(thUpdErr, "failed to promote AgentThread runtime_mode in tx thread_id=%s", threadID)
				return nil, err
			}
			if thRows, rErr := thRes.RowsAffected(); rErr == nil && thRows > 0 {
				var thRow agentThreadRow
				if gErr := tx.GetBuilder(&thRow, s.threadSelectBuilder().Where(sq.Eq{"id": threadID})); gErr == nil {
					if mTh, mErr := thRow.toModel(); mErr == nil {
						updatedThread = mTh
					}
				}
			}
		}
	}

	var remainingPending []*model.AgentRuntimeRequest
	derivedStatus := curRunStatus
	if runID != "" {
		remainingPending, derivedStatus, err = s.reconcileRunWaitingStatusTx(tx, runID, curRunStatus)
		if err != nil {
			tx.PoisonAndClose()
			return nil, err
		}
	}

	if commitErr := tx.CommitWithAbsoluteDeadline(confirmDeadline, txCancel); commitErr != nil {
		err = errors.Wrap(commitErr, "commit_transaction")
		return nil, err
	}
	return &model.RuntimeRequestDeliveryResult{
		Confirmed:        true,
		RemainingPending: remainingPending,
		ResolvedSiblings: resolvedSiblings,
		DerivedRunStatus: derivedStatus,
		UpdatedThread:    updatedThread,
	}, nil
}

// ExecuteFencedForEnvAndRun holds canonical PostgreSQL FOR UPDATE row locks on
// AgentEnvironments -> AgentRuns, verifies the environment is active/non-deleted/non-suspended
// and owned by expectedNodeID (when requireNodeMatch is true) and the run is non-terminal, and
// invokes fn while STILL holding both PostgreSQL row locks so cross-pod side effects (such as
// publishing approval "continue" vs force-suspend/cancel "cancel") are strictly totally ordered
// across pods (Major #4).
func (s *SqlAgentHarnessStore) ExecuteFencedForEnvAndRun(
	rctx request.CTX,
	envID string,
	runID string,
	expectedNodeID string,
	requireNodeMatch bool,
	fn func(ctx context.Context) error,
) (bool, error) {
	if envID == "" || runID == "" || fn == nil {
		return false, nil
	}
	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
	}
	if err := parentCtx.Err(); err != nil {
		return false, err
	}

	lockCtx, lockCancel := context.WithTimeout(parentCtx, fencedDeliveryLockTimeout)
	lockDeadline, hasDL := lockCtx.Deadline()
	if !hasDL {
		lockDeadline = time.Now().Add(fencedDeliveryLockTimeout)
	}
	txCtx, txCancel := context.WithCancel(context.Background())
	tx, closeConn, err := s.GetMaster().BeginBounded(lockCtx, txCtx, nil)
	if err != nil {
		lockCancel()
		txCancel()
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer func() {
		finalizeTransactionX(tx, &err)
		txCancel()
		closeConn()
	}()

	tx.SetTransportDeadline(lockDeadline)
	tx.ctx = lockCtx

	var envRow struct {
		ConnectedNodeID string `db:"connectednodeid"`
		Status          string `db:"status"`
		DeleteAt        int64  `db:"deleteat"`
	}
	envQuery := s.getQueryBuilder().
		Select("connectednodeid", "status", "deleteat").
		From(agentEnvironmentsTable).
		Where(sq.Eq{"id": envID}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&envRow, envQuery); err != nil {
		lockCancel()
		if err == sql.ErrNoRows {
			tx.ClearTransportDeadline()
			err = nil
			return false, nil
		}
		tx.PoisonAndClose()
		return false, errors.Wrapf(err, "failed to lock AgentEnvironment id=%s on ExecuteFencedForEnvAndRun", envID)
	}
	if envRow.DeleteAt != 0 || model.AgentEnvironmentStatus(envRow.Status) == model.AgentEnvStatusSuspended {
		tx.ClearTransportDeadline()
		lockCancel()
		return false, nil
	}
	if requireNodeMatch && strings.TrimSpace(envRow.ConnectedNodeID) != expectedNodeID {
		tx.ClearTransportDeadline()
		lockCancel()
		return false, nil
	}

	var rawRunStatus string
	runQuery := s.getQueryBuilder().
		Select("status").
		From(agentRunsTable).
		Where(sq.Eq{"id": runID}).
		Suffix("FOR UPDATE")
	if err = tx.GetBuilder(&rawRunStatus, runQuery); err != nil {
		lockCancel()
		if err == sql.ErrNoRows {
			tx.ClearTransportDeadline()
			err = nil
			return false, nil
		}
		tx.PoisonAndClose()
		return false, errors.Wrapf(err, "failed to lock AgentRun id=%s on ExecuteFencedForEnvAndRun", runID)
	}
	if model.AgentRunStatus(rawRunStatus).IsTerminal() {
		tx.ClearTransportDeadline()
		lockCancel()
		return false, nil
	}

	tx.ClearTransportDeadline()
	lockCancel()
	tx.ctx = nil

	// Strictly bound fn() with a hard publication context deadline so a stalled WebSocket hub
	// broadcast can NEVER retain a PostgreSQL writer pool connection or row locks indefinitely (Major #4).
	pubCtx, pubCancel := context.WithTimeout(txCtx, fencedApprovalPublishTimeout)
	err = fn(pubCtx)
	pubCancel()
	if err != nil {
		return false, err
	}
	if commitErr := tx.CommitWithDeadline(fencedDeliveryConfirmTimeout, txCancel); commitErr != nil {
		err = errors.Wrap(commitErr, "commit_transaction")
		return false, err
	}
	return true, nil
}

// RevertRuntimeRequestToPending atomically reverts an undelivered pending_delivery claim back to
// pending and reconciles AgentRuns.Status under AgentRuns FOR UPDATE -> AgentRuntimeRequests FOR UPDATE.
// If the parent run is already terminal, it retires/expires the undelivered claim instead of
// resurrecting a pending request on a terminal run (Major #3).
func (s *SqlAgentHarnessStore) RevertRuntimeRequestToPending(
	rctx request.CTX,
	id string,
	expectedStatus model.AgentRuntimeRequestStatus,
	expectedResolvedAt int64,
	expectedClaimToken string,
) (bool, error) {
	if id == "" || !expectedStatus.IsValid() || expectedStatus == model.AgentRuntimeRequestStatusPending || expectedResolvedAt <= 0 || expectedClaimToken == "" {
		return false, nil
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := s.GetMaster().BeginWithContext(ctx, nil)
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	var runID string
	lookupQuery := s.getQueryBuilder().
		Select("runid").
		From(agentRuntimeRequestsTable).
		Where(sq.Eq{"id": id})
	if err = tx.GetBuilder(&runID, lookupQuery); err != nil {
		if err == sql.ErrNoRows {
			err = nil
			return false, nil
		}
		return false, errors.Wrapf(err, "failed to look up runid for AgentRuntimeRequest id=%s on revert", id)
	}

	var rawRunStatus string
	hasRun := false
	if runID != "" {
		lockRunQuery := s.getQueryBuilder().
			Select("status").
			From(agentRunsTable).
			Where(sq.Eq{"id": runID}).
			Suffix("FOR UPDATE")
		if rErr := tx.GetBuilder(&rawRunStatus, lockRunQuery); rErr != nil {
			if rErr != sql.ErrNoRows {
				err = errors.Wrapf(rErr, "failed to lock AgentRun id=%s on RevertRuntimeRequestToPending", runID)
				return false, err
			}
		} else {
			hasRun = true
		}
	}
	curRunStatus := model.AgentRunStatus(rawRunStatus)

	lockReqQuery := s.getQueryBuilder().
		Select("id").
		From(agentRuntimeRequestsTable).
		Where(sq.And{
			sq.Eq{
				"id":         id,
				"status":     string(expectedStatus),
				"resolvedat": expectedResolvedAt,
			},
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'state', '') = ?",
				model.RuntimeRequestDeliveryPending,
			),
			sq.Expr(
				"COALESCE(response->'"+runtimeRequestDeliveryMetaKey+"'->>'claim_token', '') = ?",
				expectedClaimToken,
			),
		}).
		Suffix("FOR UPDATE")
	var matchedID string
	if err = tx.GetBuilder(&matchedID, lockReqQuery); err != nil {
		if err == sql.ErrNoRows {
			err = nil
			return false, nil
		}
		return false, errors.Wrapf(err, "failed to lock AgentRuntimeRequest id=%s on revert", id)
	}

	if hasRun && curRunStatus.IsTerminal() {
		retireQuery := s.getQueryBuilder().
			Update(agentRuntimeRequestsTable).
			Set("status", string(model.AgentRuntimeRequestStatusExpired)).
			Set("response", "{}").
			Set("resolvedat", model.GetMillis()).
			Where(sq.Eq{"id": id})
		if _, err = tx.ExecBuilder(retireQuery); err != nil {
			return false, errors.Wrapf(err, "failed to retire undelivered AgentRuntimeRequest id=%s on terminal run", id)
		}
		if err = tx.Commit(); err != nil {
			return false, errors.Wrap(err, "commit_transaction")
		}
		return false, nil
	}

	revertQuery := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusPending)).
		Set("response", "{}").
		Set("resolvedat", 0).
		Where(sq.Eq{"id": id})
	if _, err = tx.ExecBuilder(revertQuery); err != nil {
		return false, errors.Wrapf(err, "failed to revert AgentRuntimeRequest id=%s to pending", id)
	}

	if hasRun {
		if _, _, err = s.reconcileRunWaitingStatusTx(tx, runID, curRunStatus); err != nil {
			return false, err
		}
	}
	if err = tx.Commit(); err != nil {
		return false, errors.Wrap(err, "commit_transaction")
	}
	return true, nil
}

func (s *SqlAgentHarnessStore) ExpireAllPendingRequests(rctx request.CTX, envID string, resolvedAt int64) (int64, error) {
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}

	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("id").
		From(agentThreadsTable).
		Where(sq.Eq{"environmentid": envID}).
		ToSql()
	if err != nil {
		return 0, errors.Wrap(err, "failed to build thread subquery for ExpireAllPendingRequests")
	}

	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusExpired)).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{"status": string(model.AgentRuntimeRequestStatusPending)}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return 0, errors.Wrapf(err, "failed to expire pending AgentRuntimeRequests for env=%s", envID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, errors.Wrap(err, "failed to read RowsAffected on ExpireAllPendingRequests")
	}
	return n, nil
}

func (s *SqlAgentHarnessStore) ExpireAllPendingRequestsForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	resolvedAt int64,
) (int64, error) {
	if envID == "" || expectedNodeID == "" {
		return 0, nil
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	return s.expirePendingRequestsForNodeT(s.GetMaster(), envID, expectedNodeID, resolvedAt)
}

// expirePendingRequestsForNodeT holds the SQL of ExpireAllPendingRequestsForNode so it can run
// on the master handle or inside a transaction (ReclaimStaleEnvironment). Callers validate inputs.
func (s *SqlAgentHarnessStore) expirePendingRequestsForNodeT(db sqlxExecutor, envID string, expectedNodeID string, resolvedAt int64) (int64, error) {
	subSQL, subArgs, err := s.getSubQueryBuilder().
		Select("t.id").
		From(agentThreadsTable + " t").
		Join(agentEnvironmentsTable + " e ON e.id = t.environmentid").
		Where(sq.Eq{
			"t.environmentid":   envID,
			"e.connectednodeid": expectedNodeID,
		}).
		ToSql()
	if err != nil {
		return 0, errors.Wrap(err, "failed to build fenced thread subquery for ExpireAllPendingRequestsForNode")
	}

	query := s.getQueryBuilder().
		Update(agentRuntimeRequestsTable).
		Set("status", string(model.AgentRuntimeRequestStatusExpired)).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{"status": string(model.AgentRuntimeRequestStatusPending)}).
		Where(sq.Expr("agentthreadid IN ("+subSQL+")", subArgs...))

	res, err := db.ExecBuilder(query)
	if err != nil {
		return 0, errors.Wrapf(err, "failed to expire pending AgentRuntimeRequests for env=%s node=%s", envID, expectedNodeID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, errors.Wrap(err, "failed to read RowsAffected on ExpireAllPendingRequestsForNode")
	}
	return n, nil
}

// --- Schedules ---

type agentScheduleRow struct {
	Id              string `db:"id"`
	UserId          string `db:"userid"`
	BotUserId       string `db:"botuserid"`
	ChannelId       string `db:"channelid"`
	Title           string `db:"title"`
	Prompt          string `db:"prompt"`
	CronExpr        string `db:"cronexpr"`
	IntervalSeconds int    `db:"intervalseconds"`
	NextRunAt       int64  `db:"nextrunat"`
	LastRunAt       int64  `db:"lastrunat"`
	LastRunId       string `db:"lastrunid"`
	LastError       string `db:"lasterror"`
	Driver          string `db:"driver"`
	Model           string `db:"model"`
	Cwd             string `db:"cwd"`
	RuntimeMode     string `db:"runtimemode"`
	Enabled         bool   `db:"enabled"`
	CreateAt        int64  `db:"createat"`
	UpdateAt        int64  `db:"updateat"`
	DeleteAt        int64  `db:"deleteat"`
}

func (r *agentScheduleRow) toModel() *model.AgentSchedule {
	return &model.AgentSchedule{
		Id:              r.Id,
		UserId:          r.UserId,
		BotUserId:       r.BotUserId,
		ChannelId:       r.ChannelId,
		Title:           r.Title,
		Prompt:          r.Prompt,
		CronExpr:        r.CronExpr,
		IntervalSeconds: r.IntervalSeconds,
		NextRunAt:       r.NextRunAt,
		LastRunAt:       r.LastRunAt,
		LastRunId:       r.LastRunId,
		LastError:       r.LastError,
		Driver:          model.AgentDriverKind(r.Driver),
		Model:           r.Model,
		Cwd:             r.Cwd,
		RuntimeMode:     model.AgentRuntimeMode(r.RuntimeMode),
		Enabled:         r.Enabled,
		CreateAt:        r.CreateAt,
		UpdateAt:        r.UpdateAt,
		DeleteAt:        r.DeleteAt,
	}
}

func (s *SqlAgentHarnessStore) scheduleSelectQuery() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"userid",
			"botuserid",
			"channelid",
			"title",
			"prompt",
			"cronexpr",
			"intervalseconds",
			"nextrunat",
			"lastrunat",
			"lastrunid",
			"lasterror",
			"driver",
			"model",
			"cwd",
			"runtimemode",
			"enabled",
			"createat",
			"updateat",
			"deleteat",
		).
		From(agentSchedulesTable)
}

func (s *SqlAgentHarnessStore) SaveSchedule(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentSchedule, error) {
	if schedule == nil {
		return nil, store.NewErrInvalidInput("AgentSchedule", "schedule", nil)
	}
	cp := schedule.Clone()
	cp.PreSave()
	if appErr := cp.IsValid(); appErr != nil {
		return nil, appErr
	}

	query := s.getQueryBuilder().
		Insert(agentSchedulesTable).
		Columns(
			"id", "userid", "botuserid", "channelid", "title", "prompt",
			"cronexpr", "intervalseconds", "nextrunat", "lastrunat", "lastrunid", "lasterror",
			"driver", "model", "cwd", "runtimemode", "enabled",
			"createat", "updateat", "deleteat",
		).
		Values(
			cp.Id, cp.UserId, cp.BotUserId, cp.ChannelId, cp.Title, cp.Prompt,
			cp.CronExpr, cp.IntervalSeconds, cp.NextRunAt, cp.LastRunAt, cp.LastRunId, cp.LastError,
			string(cp.Driver), cp.Model, cp.Cwd, string(cp.RuntimeMode), cp.Enabled,
			cp.CreateAt, cp.UpdateAt, cp.DeleteAt,
		)

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		if IsUniqueConstraintError(err, []string{"agentschedules_pkey"}) {
			return nil, store.NewErrConflict("AgentSchedule", err, cp.Id)
		}
		return nil, errors.Wrap(err, "failed to save AgentSchedule")
	}
	return cp, nil
}

func (s *SqlAgentHarnessStore) GetSchedule(rctx request.CTX, id string) (*model.AgentSchedule, error) {
	var row agentScheduleRow
	query := s.scheduleSelectQuery().Where(sq.Eq{"id": id, "deleteat": 0})
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentSchedule", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentSchedule id=%s", id)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) ListSchedulesByUser(rctx request.CTX, userID string) ([]*model.AgentSchedule, error) {
	var rows []agentScheduleRow
	query := s.scheduleSelectQuery().
		Where(sq.Eq{"userid": userID, "deleteat": 0}).
		OrderBy("createat DESC", "id DESC")
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrapf(err, "failed to list AgentSchedules for user=%s", userID)
	}
	out := make([]*model.AgentSchedule, 0, len(rows))
	for i := range rows {
		out = append(out, rows[i].toModel())
	}
	return out, nil
}

func (s *SqlAgentHarnessStore) CountSchedulesByUser(rctx request.CTX, userID string) (int64, error) {
	var count int64
	query := s.getQueryBuilder().
		Select("COUNT(*)").
		From(agentSchedulesTable).
		Where(sq.Eq{"userid": userID, "deleteat": 0})
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&count, query); err != nil {
		return 0, errors.Wrapf(err, "failed to count AgentSchedules for user=%s", userID)
	}
	return count, nil
}

func (s *SqlAgentHarnessStore) UpdateSchedule(rctx request.CTX, schedule *model.AgentSchedule) (*model.AgentSchedule, error) {
	if schedule == nil {
		return nil, store.NewErrInvalidInput("AgentSchedule", "schedule", nil)
	}
	cp := schedule.Clone()
	cp.PreUpdate()
	if appErr := cp.IsValid(); appErr != nil {
		return nil, appErr
	}

	query := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("channelid", cp.ChannelId).
		Set("title", cp.Title).
		Set("prompt", cp.Prompt).
		Set("cronexpr", cp.CronExpr).
		Set("intervalseconds", cp.IntervalSeconds).
		Set("nextrunat", cp.NextRunAt).
		Set("driver", string(cp.Driver)).
		Set("model", cp.Model).
		Set("cwd", cp.Cwd).
		Set("runtimemode", string(cp.RuntimeMode)).
		Set("enabled", cp.Enabled).
		Set("updateat", cp.UpdateAt).
		Where(sq.Eq{"id": cp.Id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return nil, errors.Wrapf(err, "failed to update AgentSchedule id=%s", cp.Id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, errors.Wrap(err, "failed to read RowsAffected on UpdateSchedule")
	}
	if n == 0 {
		return nil, store.NewErrNotFound("AgentSchedule", cp.Id)
	}
	return cp, nil
}

func (s *SqlAgentHarnessStore) DeleteSchedule(rctx request.CTX, id string, deleteAt int64) error {
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	query := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("deleteat", deleteAt).
		Set("updateat", deleteAt).
		Set("enabled", false).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to delete AgentSchedule id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on DeleteSchedule")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentSchedule", id)
	}
	return nil
}

func (s *SqlAgentHarnessStore) ListDueSchedules(rctx request.CTX, nowMillis int64, limit int) ([]*model.AgentSchedule, error) {
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows []agentScheduleRow
	query := s.scheduleSelectQuery().
		Where(sq.Eq{"deleteat": 0, "enabled": true}).
		Where(sq.Gt{"nextrunat": 0}).
		Where(sq.LtOrEq{"nextrunat": nowMillis}).
		OrderBy("nextrunat ASC", "id ASC").
		Limit(uint64(limit))
	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrap(err, "failed to list due AgentSchedules")
	}
	out := make([]*model.AgentSchedule, 0, len(rows))
	for i := range rows {
		out = append(out, rows[i].toModel())
	}
	return out, nil
}

// ClaimDueSchedule atomically advances nextrunat from expectedNextRunAt to newNextRunAt.
// Returns true iff this node won the compare-and-swap claim (preventing HA double-fires).
// Intentionally does NOT advance lastrunat (which is written only when a run actually executes),
// so a skipped overlapping tick preserves the schedule's genuine last-run timestamp.
func (s *SqlAgentHarnessStore) ClaimDueSchedule(rctx request.CTX, id string, expectedNextRunAt int64, newNextRunAt int64, updateAt int64) (bool, error) {
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}
	query := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("nextrunat", newNextRunAt).
		Set("updateat", updateAt).
		Where(sq.Eq{
			"id":        id,
			"deleteat":  0,
			"enabled":   true,
			"nextrunat": expectedNextRunAt,
		})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to claim due AgentSchedule id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on ClaimDueSchedule")
	}
	return n == 1, nil
}

func (s *SqlAgentHarnessStore) RecordScheduleRunResult(rctx request.CTX, id string, lastRunAt int64, lastRunID string, lastError string) error {
	if lastRunAt <= 0 {
		lastRunAt = model.GetMillis()
	}
	if utf8.RuneCountInString(lastError) > model.AgentScheduleLastErrorMaxRunes {
		lastError = string([]rune(lastError)[:model.AgentScheduleLastErrorMaxRunes])
	}
	query := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("lastrunat", lastRunAt).
		Set("lastrunid", lastRunID).
		Set("lasterror", lastError).
		Set("updateat", lastRunAt).
		Where(sq.Eq{"id": id, "deleteat": 0})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return errors.Wrapf(err, "failed to record run result for AgentSchedule id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return errors.Wrap(err, "failed to read RowsAffected on RecordScheduleRunResult")
	}
	if n == 0 {
		return store.NewErrNotFound("AgentSchedule", id)
	}
	return nil
}
