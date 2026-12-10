// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"database/sql"
	"encoding/json"
	"unicode/utf8"

	sq "github.com/mattermost/squirrel"
	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	agentHTMLArtifactsTable  = "agenthtmlartifacts"
	agentSecretRequestsTable = "agentsecretrequests"
	defaultSecretRefTTLMs    = int64(15 * 60 * 1000)
)

// ClaimScheduleExecution atomically acquires an execution claim on an AgentSchedule
// iff no non-stale claim is held and the schedule does not already have an active run.
// Runs inside a transaction that locks the schedule row FOR UPDATE *before* checking
// agentruns so PostgreSQL READ COMMITTED always evaluates active-run visibility using
// a fresh post-lock snapshot (preventing the single-statement UPDATE...NOT EXISTS race
// with SaveRunIfScheduleClaimHeld). Never overwrites lastrunid before a run exists.
func (s *SqlAgentHarnessStore) ClaimScheduleExecution(rctx request.CTX, id string, claimToken string, nowMillis int64, staleAfterMillis int64) (bool, error) {
	if id == "" || claimToken == "" {
		return false, store.NewErrInvalidInput("AgentSchedule", "claim", nil)
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	if staleAfterMillis <= 0 {
		staleAfterMillis = 5 * 60 * 1000
	}
	staleCutoff := nowMillis - staleAfterMillis

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Step 1: Acquire exclusive row lock on the schedule FIRST.
	// Any concurrent SaveRunIfScheduleClaimHeld holding FOR UPDATE commits its agentruns
	// insert and updates lastrunid BEFORE this SELECT returns.
	lockQuery := s.getQueryBuilder().
		Select("lastrunid", "lastrunclaimtoken", "lastrunclaimat").
		From(agentSchedulesTable).
		Where(sq.Eq{"id": id, "deleteat": 0}).
		Suffix("FOR UPDATE")
	var row struct {
		LastRunId         string `db:"lastrunid"`
		LastRunClaimToken string `db:"lastrunclaimtoken"`
		LastRunClaimAt    int64  `db:"lastrunclaimat"`
	}
	if err = tx.GetBuilder(&row, lockQuery); err != nil {
		if err == sql.ErrNoRows {
			err = nil
			return false, nil
		}
		return false, errors.Wrapf(err, "failed to lock schedule id=%s for claim", id)
	}

	if row.LastRunClaimToken != "" && row.LastRunClaimAt > staleCutoff {
		return false, nil
	}

	// Step 2: Under the FOR UPDATE lock, run a separate SELECT so PostgreSQL takes a
	// fresh READ COMMITTED snapshot guaranteed to observe any run committed before we
	// acquired the lock. Check both lastrunid and any prior claim token.
	candidateRunIDs := make([]string, 0, 2)
	if row.LastRunId != "" {
		candidateRunIDs = append(candidateRunIDs, row.LastRunId)
	}
	if row.LastRunClaimToken != "" && row.LastRunClaimToken != row.LastRunId {
		candidateRunIDs = append(candidateRunIDs, row.LastRunClaimToken)
	}
	if len(candidateRunIDs) > 0 {
		activeCheckQuery := s.getQueryBuilder().
			Select("id").
			From(agentRunsTable).
			Where(sq.Eq{
				"id": candidateRunIDs,
				"status": []string{
					string(model.AgentRunStatusQueued),
					string(model.AgentRunStatusProvisioningEnvironment),
					string(model.AgentRunStatusRunning),
					string(model.AgentRunStatusWaitingApproval),
					string(model.AgentRunStatusWaitingInput),
				},
			}).
			Limit(1)
		var activeRunID string
		if checkErr := tx.GetBuilder(&activeRunID, activeCheckQuery); checkErr == nil {
			return false, nil
		} else if checkErr != sql.ErrNoRows {
			err = errors.Wrapf(checkErr, "failed to check active runs for schedule id=%s", id)
			return false, err
		}
	}

	// Step 3: Record the claim token without modifying lastrunid (lastrunid is updated
	// atomically only when SaveRunIfScheduleClaimHeld actually inserts the run row).
	updateQuery := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("lastrunclaimtoken", claimToken).
		Set("lastrunclaimat", nowMillis).
		Set("updateat", nowMillis).
		Where(sq.Eq{"id": id, "deleteat": 0})
	if _, err = tx.ExecBuilder(updateQuery); err != nil {
		return false, errors.Wrapf(err, "failed to claim schedule execution id=%s", id)
	}

	if err = tx.Commit(); err != nil {
		return false, errors.Wrap(err, "commit_transaction")
	}
	return true, nil
}

// ReleaseScheduleClaim releases the execution claim token and records the resulting run metadata.
// Only updates lastrunid/lastrunat when a run actually succeeded (lastRunID != "" && lastError == "");
// on pre-run failure, the previous actual lastrunid (including "" on first execution) remains intact.
func (s *SqlAgentHarnessStore) ReleaseScheduleClaim(rctx request.CTX, id string, claimToken string, lastRunAt int64, lastRunID string, lastError string) error {
	if lastRunAt <= 0 {
		lastRunAt = model.GetMillis()
	}
	if utf8.RuneCountInString(lastError) > model.AgentScheduleLastErrorMaxRunes {
		lastError = string([]rune(lastError)[:model.AgentScheduleLastErrorMaxRunes])
	}

	builder := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("lastrunclaimtoken", "").
		Set("lastrunclaimat", 0).
		Set("updateat", lastRunAt).
		Set("lasterror", lastError)
	if lastRunID != "" && lastError == "" {
		builder = builder.Set("lastrunid", lastRunID).Set("lastrunat", lastRunAt)
	}
	builder = builder.Where(sq.Eq{
		"id":                id,
		"lastrunclaimtoken": claimToken,
	})

	if _, err := s.GetMaster().ExecBuilder(builder); err != nil {
		return errors.Wrapf(err, "failed to release schedule claim id=%s", id)
	}
	return nil
}

// SaveRunIfScheduleClaimHeld atomically verifies that scheduleID still holds claimToken (via FOR UPDATE)
// and inserts the AgentRun inside the same database transaction. If the worker stalled until another
// worker took over the stale claim, this returns ErrConflict without creating a duplicate run.
func (s *SqlAgentHarnessStore) SaveRunIfScheduleClaimHeld(rctx request.CTX, run *model.AgentRun, scheduleID string, claimToken string) (*model.AgentRun, error) {
	if run == nil || scheduleID == "" || claimToken == "" {
		return nil, store.NewErrInvalidInput("AgentRun", "schedule_claim", nil)
	}
	run = run.Clone()
	run.PreSave()
	if err := run.IsValid(); err != nil {
		return nil, err
	}

	usageJSON, err := json.Marshal(run.Usage)
	if err != nil {
		return nil, errors.Wrap(err, "failed to marshal run usage")
	}

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Acquire a row-level exclusive lock on the schedule AND verify the caller still owns the claim token.
	// Concurrent ClaimScheduleExecution calls will block on this row lock until our run insert commits,
	// after which their NOT EXISTS (active run) predicate sees our inserted queued run.
	lockScheduleQuery := s.getQueryBuilder().
		Select("id").
		From(agentSchedulesTable).
		Where(sq.Eq{
			"id":                scheduleID,
			"deleteat":          0,
			"lastrunclaimtoken": claimToken,
		}).
		Suffix("FOR UPDATE")
	var lockedScheduleID string
	if err = tx.GetBuilder(&lockedScheduleID, lockScheduleQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrConflict("AgentSchedule", nil, "schedule execution claim expired or was superseded")
			return nil, err
		}
		return nil, errors.Wrapf(err, "failed to verify schedule claim schedule_id=%s", scheduleID)
	}

	lockThreadQuery := s.getQueryBuilder().
		Select("id", "environmentid", "archivedat").
		From(agentThreadsTable).
		Where(sq.Eq{"id": run.AgentThreadId, "deleteat": 0}).
		Suffix("FOR SHARE")
	var lockedThread struct {
		Id            string `db:"id"`
		EnvironmentId string `db:"environmentid"`
		ArchivedAt    int64  `db:"archivedat"`
	}
	if err = tx.GetBuilder(&lockedThread, lockThreadQuery); err != nil {
		if err == sql.ErrNoRows {
			err = store.NewErrNotFound("AgentThread", run.AgentThreadId)
			return nil, err
		}
		return nil, errors.Wrapf(err, "failed to lock parent AgentThread id=%s on SaveRunIfScheduleClaimHeld", run.AgentThreadId)
	}
	if lockedThread.ArchivedAt != 0 {
		err = store.ErrAgentThreadArchived
		return nil, err
	}

	if lockedThread.EnvironmentId != "" {
		lockEnvQuery := s.getQueryBuilder().
			Select("id").
			From(agentEnvironmentsTable).
			Where(sq.Eq{"id": lockedThread.EnvironmentId, "deleteat": 0}).
			Suffix("FOR SHARE")
		var lockedEnvID string
		if envErr := tx.GetBuilder(&lockedEnvID, lockEnvQuery); envErr != nil && envErr != sql.ErrNoRows {
			err = errors.Wrapf(envErr, "failed to lock parent AgentEnvironment id=%s on SaveRunIfScheduleClaimHeld", lockedThread.EnvironmentId)
			return nil, err
		}
	}

	insertQuery := s.getQueryBuilder().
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

	if _, err = tx.ExecBuilder(insertQuery); err != nil {
		return nil, errors.Wrap(err, "failed to save AgentRun under schedule claim")
	}

	// Atomically point agentschedules.lastrunid at the newly created run inside the same
	// transaction so even if the worker dies before ReleaseScheduleClaim, subsequent
	// ClaimScheduleExecution calls always detect the active run.
	updateScheduleRunQuery := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("lastrunid", run.Id).
		Set("lastrunat", run.CreateAt).
		Set("updateat", run.CreateAt).
		Where(sq.Eq{
			"id":                scheduleID,
			"lastrunclaimtoken": claimToken,
		})
	if _, err = tx.ExecBuilder(updateScheduleRunQuery); err != nil {
		return nil, errors.Wrapf(err, "failed to record lastrunid on schedule id=%s", scheduleID)
	}

	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}
	return run, nil
}

// ResumeScheduleWithAllowedRuntimeModes atomically enables a schedule iff it belongs to ownerUserID,
// is not deleted, and its current runtimemode is within allowedModes (preventing TOCTOU escalation
// if the owner concurrently raises the schedule's runtime_mode between a pre-check and update).
func (s *SqlAgentHarnessStore) ResumeScheduleWithAllowedRuntimeModes(
	rctx request.CTX,
	id string,
	ownerUserID string,
	allowedModes []model.AgentRuntimeMode,
	nextRunAt int64,
	updateAt int64,
) (*model.AgentSchedule, bool, error) {
	if id == "" || ownerUserID == "" || len(allowedModes) == 0 {
		return nil, false, nil
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}

	modeStrings := make([]string, 0, len(allowedModes))
	for _, m := range allowedModes {
		modeStrings = append(modeStrings, string(m))
	}

	updateQuery := s.getQueryBuilder().
		Update(agentSchedulesTable).
		Set("enabled", true).
		Set("nextrunat", sq.Expr("CASE WHEN enabled = false OR nextrunat <= 0 THEN ? ELSE nextrunat END", nextRunAt)).
		Set("lasterror", sq.Expr("CASE WHEN enabled = false OR nextrunat <= 0 THEN '' ELSE lasterror END")).
		Set("updateat", updateAt).
		Where(sq.Eq{
			"id":          id,
			"userid":      ownerUserID,
			"deleteat":    0,
			"runtimemode": modeStrings,
		})

	res, err := s.GetMaster().ExecBuilder(updateQuery)
	if err != nil {
		return nil, false, errors.Wrapf(err, "failed to conditionally resume AgentSchedule id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, false, errors.Wrap(err, "failed to read RowsAffected on ResumeScheduleWithAllowedRuntimeModes")
	}
	if n == 0 {
		return nil, false, nil
	}

	updated, err := s.GetSchedule(store.RequestContextWithMaster(rctx), id)
	if err != nil {
		return nil, false, err
	}
	return updated, true, nil
}

type agentHTMLArtifactRow struct {
	Id          string `db:"id"`
	ThreadId    string `db:"threadid"`
	RunId       string `db:"runid"`
	OwnerUserId string `db:"owneruserid"`
	ChannelId   string `db:"channelid"`
	Title       string `db:"title"`
	HTML        string `db:"html"`
	Width       int    `db:"width"`
	Height      int    `db:"height"`
	CreateAt    int64  `db:"createat"`
}

func (r *agentHTMLArtifactRow) toModel() *model.AgentHTMLArtifact {
	return &model.AgentHTMLArtifact{
		Id:          r.Id,
		ThreadId:    r.ThreadId,
		RunId:       r.RunId,
		OwnerUserId: r.OwnerUserId,
		ChannelId:   r.ChannelId,
		Title:       r.Title,
		HTML:        r.HTML,
		Width:       r.Width,
		Height:      r.Height,
		CreateAt:    r.CreateAt,
	}
}

func (s *SqlAgentHarnessStore) SaveHTMLArtifact(rctx request.CTX, artifact *model.AgentHTMLArtifact) (*model.AgentHTMLArtifact, error) {
	if artifact == nil || artifact.Id == "" || artifact.OwnerUserId == "" {
		return nil, store.NewErrInvalidInput("AgentHTMLArtifact", "artifact", nil)
	}
	cp := artifact.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}

	query := s.getQueryBuilder().
		Insert(agentHTMLArtifactsTable).
		Columns("id", "threadid", "runid", "owneruserid", "channelid", "title", "html", "width", "height", "createat").
		Values(cp.Id, cp.ThreadId, cp.RunId, cp.OwnerUserId, cp.ChannelId, cp.Title, cp.HTML, cp.Width, cp.Height, cp.CreateAt)

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		return nil, errors.Wrapf(err, "failed to save AgentHTMLArtifact id=%s", cp.Id)
	}
	return cp, nil
}

func (s *SqlAgentHarnessStore) GetHTMLArtifact(rctx request.CTX, id string) (*model.AgentHTMLArtifact, error) {
	var row agentHTMLArtifactRow
	query := s.getQueryBuilder().
		Select("id", "threadid", "runid", "owneruserid", "channelid", "title", "html", "width", "height", "createat").
		From(agentHTMLArtifactsTable).
		Where(sq.Eq{"id": id})

	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentHTMLArtifact", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentHTMLArtifact id=%s", id)
	}
	return row.toModel(), nil
}

type agentSecretRequestRow struct {
	Id          string `db:"id"`
	ThreadId    string `db:"threadid"`
	RunId       string `db:"runid"`
	OwnerUserId string `db:"owneruserid"`
	Title       string `db:"title"`
	Description string `db:"description"`
	FieldLabel  string `db:"fieldlabel"`
	Placeholder string `db:"placeholder"`
	SecretName  string `db:"secretname"`
	State       string `db:"state"`
	SecretRef   string `db:"secretref"`
	Ciphertext  []byte `db:"ciphertext"`
	ExpiresAt   int64  `db:"expiresat"`
	CreateAt    int64  `db:"createat"`
	ResolvedAt  int64  `db:"resolvedat"`
	ConsumedAt  int64  `db:"consumedat"`
}

func (r *agentSecretRequestRow) toModel() *model.AgentSecretRequest {
	return &model.AgentSecretRequest{
		Id:          r.Id,
		ThreadId:    r.ThreadId,
		RunId:       r.RunId,
		OwnerUserId: r.OwnerUserId,
		Title:       r.Title,
		Description: r.Description,
		FieldLabel:  r.FieldLabel,
		Placeholder: r.Placeholder,
		SecretName:  r.SecretName,
		State:       r.State,
		SecretRef:   r.SecretRef,
		Ciphertext:  append([]byte(nil), r.Ciphertext...),
		ExpiresAt:   r.ExpiresAt,
		CreateAt:    r.CreateAt,
		ResolvedAt:  r.ResolvedAt,
		ConsumedAt:  r.ConsumedAt,
	}
}

func (s *SqlAgentHarnessStore) secretRequestSelectQuery() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select("id", "threadid", "runid", "owneruserid", "title", "description", "fieldlabel", "placeholder", "secretname", "state", "secretref", "ciphertext", "expiresat", "createat", "resolvedat", "consumedat").
		From(agentSecretRequestsTable)
}

func (s *SqlAgentHarnessStore) SaveSecretRequest(rctx request.CTX, req *model.AgentSecretRequest) (*model.AgentSecretRequest, error) {
	if req == nil || req.Id == "" || req.ThreadId == "" || req.OwnerUserId == "" {
		return nil, store.NewErrInvalidInput("AgentSecretRequest", "request", nil)
	}
	cp := req.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}
	query := s.getQueryBuilder().
		Insert(agentSecretRequestsTable).
		Columns("id", "threadid", "runid", "owneruserid", "title", "description", "fieldlabel", "placeholder", "secretname", "state", "secretref", "ciphertext", "expiresat", "createat", "resolvedat", "consumedat").
		Values(cp.Id, cp.ThreadId, cp.RunId, cp.OwnerUserId, cp.Title, cp.Description, cp.FieldLabel, cp.Placeholder, cp.SecretName, cp.State, cp.SecretRef, cp.Ciphertext, cp.ExpiresAt, cp.CreateAt, cp.ResolvedAt, cp.ConsumedAt)

	if _, err := s.GetMaster().ExecBuilder(query); err != nil {
		return nil, errors.Wrapf(err, "failed to save AgentSecretRequest id=%s", cp.Id)
	}
	return cp, nil
}

func (s *SqlAgentHarnessStore) GetSecretRequest(rctx request.CTX, id string) (*model.AgentSecretRequest, error) {
	var row agentSecretRequestRow
	query := s.secretRequestSelectQuery().Where(sq.Eq{"id": id})
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, query); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentSecretRequest", id)
		}
		return nil, errors.Wrapf(err, "failed to get AgentSecretRequest id=%s", id)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) ListPendingSecretRequests(rctx request.CTX, threadID string, ownerUserID string, nowMillis int64) ([]*model.AgentSecretRequest, error) {
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	var rows []agentSecretRequestRow
	query := s.secretRequestSelectQuery().
		Where(sq.Eq{
			"threadid":    threadID,
			"owneruserid": ownerUserID,
			"state":       "pending",
		}).
		Where(sq.Gt{"expiresat": nowMillis}).
		OrderBy("createat ASC", "id ASC")

	if err := s.DBXFromContext(rctx.Context()).SelectBuilder(&rows, query); err != nil {
		return nil, errors.Wrap(err, "failed to list pending AgentSecretRequests")
	}
	out := make([]*model.AgentSecretRequest, 0, len(rows))
	for i := range rows {
		m := rows[i].toModel()
		m.Ciphertext = nil
		m.SecretRef = ""
		out = append(out, m)
	}
	return out, nil
}

func (s *SqlAgentHarnessStore) SubmitSecretRequest(rctx request.CTX, id string, ownerUserID string, secretRef string, ciphertext []byte, resolvedAt int64) (bool, error) {
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	refExpiresAt := resolvedAt + defaultSecretRefTTLMs
	query := s.getQueryBuilder().
		Update(agentSecretRequestsTable).
		Set("state", "submitted").
		Set("secretref", secretRef).
		Set("ciphertext", ciphertext).
		Set("resolvedat", resolvedAt).
		Set("expiresat", refExpiresAt).
		Where(sq.Eq{
			"id":          id,
			"owneruserid": ownerUserID,
			"state":       "pending",
		}).
		Where(sq.Gt{"expiresat": resolvedAt})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to submit AgentSecretRequest id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on SubmitSecretRequest")
	}
	return n == 1, nil
}

func (s *SqlAgentHarnessStore) DeclineSecretRequest(rctx request.CTX, id string, ownerUserID string, resolvedAt int64) (bool, error) {
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	query := s.getQueryBuilder().
		Update(agentSecretRequestsTable).
		Set("state", "declined").
		Set("secretref", "").
		Set("ciphertext", nil).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{
			"id":          id,
			"owneruserid": ownerUserID,
			"state":       "pending",
		}).
		Where(sq.Gt{"expiresat": resolvedAt})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return false, errors.Wrapf(err, "failed to decline AgentSecretRequest id=%s", id)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Wrap(err, "failed to read RowsAffected on DeclineSecretRequest")
	}
	return n == 1, nil
}

// ConsumeSecretRef atomically reads and wipes the encrypted secret payload in a single row-locked transaction.
func (s *SqlAgentHarnessStore) ConsumeSecretRef(rctx request.CTX, secretRef string, threadID string, ownerUserID string, nowMillis int64) (*model.AgentSecretRequest, error) {
	if secretRef == "" || threadID == "" || ownerUserID == "" {
		return nil, store.NewErrNotFound("AgentSecretRequest", secretRef)
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return nil, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	var row agentSecretRequestRow
	selectQuery := s.secretRequestSelectQuery().
		Where(sq.Eq{
			"secretref":   secretRef,
			"threadid":    threadID,
			"owneruserid": ownerUserID,
			"state":       "submitted",
			"consumedat":  0,
		}).
		Where(sq.Gt{"expiresat": nowMillis}).
		Suffix("FOR UPDATE")

	if err = tx.GetBuilder(&row, selectQuery); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentSecretRequest", secretRef)
		}
		return nil, errors.Wrap(err, "failed to select AgentSecretRequest for consumption")
	}

	wipeQuery := s.getQueryBuilder().
		Update(agentSecretRequestsTable).
		Set("consumedat", nowMillis).
		Set("ciphertext", nil).
		Set("secretref", "").
		Where(sq.Eq{"id": row.Id})

	if _, err = tx.ExecBuilder(wipeQuery); err != nil {
		return nil, errors.Wrap(err, "failed to wipe consumed AgentSecretRequest")
	}
	if err = tx.Commit(); err != nil {
		return nil, errors.Wrap(err, "commit_transaction")
	}

	m := row.toModel()
	m.ConsumedAt = nowMillis
	return m, nil
}

func (s *SqlAgentHarnessStore) CancelRunSecretRequests(rctx request.CTX, runID string, resolvedAt int64) (int64, error) {
	if runID == "" {
		return 0, nil
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	query := s.getQueryBuilder().
		Update(agentSecretRequestsTable).
		Set("state", "expired").
		Set("secretref", "").
		Set("ciphertext", nil).
		Set("resolvedat", resolvedAt).
		Where(sq.Eq{"runid": runID, "state": "pending"})

	res, err := s.GetMaster().ExecBuilder(query)
	if err != nil {
		return 0, errors.Wrapf(err, "failed to cancel AgentSecretRequests for run=%s", runID)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, errors.Wrap(err, "failed to read RowsAffected on CancelRunSecretRequests")
	}
	return n, nil
}
