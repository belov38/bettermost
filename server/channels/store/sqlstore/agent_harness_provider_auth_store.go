// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package sqlstore

import (
	"database/sql"

	sq "github.com/mattermost/squirrel"
	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	agentProviderAuthAttemptsTable = "agentproviderauthattempts"
	providerAuthExpiredErrorCode   = "session_ended"
	providerAuthExpiredErrorMsg    = "This sign-in session has ended. Start again to get a new link."
)

var providerAuthTerminalStates = []string{"succeeded", "failed", "canceled", "expired"}

type agentProviderAuthAttemptRow struct {
	Id                  string `db:"id"`
	OwnerUserId         string `db:"owneruserid"`
	SessionId           string `db:"sessionid"`
	EnvironmentId       string `db:"environmentid"`
	ProviderInstanceId  string `db:"providerinstanceid"`
	DriverKind          string `db:"driverkind"`
	InstanceKey         string `db:"instancekey"`
	Method              string `db:"method"`
	ConnectedNodeId     string `db:"connectednodeid"`
	ConnGen             int64  `db:"conngen"`
	State               string `db:"state"`
	ChallengeCiphertext []byte `db:"challengeciphertext"`
	ExpiresAt           int64  `db:"expiresat"`
	VerificationStatus  string `db:"verificationstatus"`
	ErrorCode           string `db:"errorcode"`
	ErrorMessage        string `db:"errormessage"`
	CreateAt            int64  `db:"createat"`
	UpdateAt            int64  `db:"updateat"`
	TerminalAt          int64  `db:"terminalat"`
}

func (r *agentProviderAuthAttemptRow) toModel() *model.AgentProviderAuthAttempt {
	if r == nil {
		return nil
	}
	var ct []byte
	if r.ChallengeCiphertext != nil {
		ct = append([]byte(nil), r.ChallengeCiphertext...)
	}
	var connGen uint64
	if r.ConnGen > 0 {
		connGen = uint64(r.ConnGen)
	}
	return &model.AgentProviderAuthAttempt{
		Id:                  r.Id,
		OwnerUserId:         r.OwnerUserId,
		SessionId:           r.SessionId,
		EnvironmentId:       r.EnvironmentId,
		ProviderInstanceId:  r.ProviderInstanceId,
		DriverKind:          model.AgentDriverKind(r.DriverKind),
		InstanceKey:         r.InstanceKey,
		Method:              model.ProviderAuthMethod(r.Method),
		ConnectedNodeId:     r.ConnectedNodeId,
		ConnGen:             connGen,
		State:               r.State,
		ChallengeCiphertext: ct,
		ExpiresAt:           r.ExpiresAt,
		VerificationStatus:  r.VerificationStatus,
		ErrorCode:           r.ErrorCode,
		ErrorMessage:        r.ErrorMessage,
		CreateAt:            r.CreateAt,
		UpdateAt:            r.UpdateAt,
		TerminalAt:          r.TerminalAt,
	}
}

func (s *SqlAgentHarnessStore) providerAuthAttemptSelectQuery() sq.SelectBuilder {
	return s.getQueryBuilder().
		Select(
			"id",
			"owneruserid",
			"sessionid",
			"environmentid",
			"providerinstanceid",
			"driverkind",
			"instancekey",
			"method",
			"connectednodeid",
			"conngen",
			"state",
			"challengeciphertext",
			"expiresat",
			"verificationstatus",
			"errorcode",
			"errormessage",
			"createat",
			"updateat",
			"terminalat",
		).
		From(agentProviderAuthAttemptsTable)
}

func (s *SqlAgentHarnessStore) ReserveProviderAuthAttempt(rctx request.CTX, attempt *model.AgentProviderAuthAttempt, nowMillis int64, retentionCutoffMillis int64) (*model.AgentProviderAuthAttempt, bool, error) {
	if attempt == nil || attempt.Id == "" || attempt.OwnerUserId == "" || attempt.SessionId == "" || attempt.EnvironmentId == "" || attempt.ProviderInstanceId == "" {
		return nil, false, store.NewErrInvalidInput("AgentProviderAuthAttempt", "id", attempt)
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}

	cp := attempt.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = nowMillis
	}
	if cp.UpdateAt == 0 {
		cp.UpdateAt = nowMillis
	}
	if cp.State == "" {
		cp.State = "starting"
	}

	tx, err := s.GetMaster().Begin()
	if err != nil {
		return nil, false, errors.Wrap(err, "begin_transaction")
	}
	defer finalizeTransactionX(tx, &err)

	// Expire any stale active attempts for this lock key so an expired attempt never blocks a new one.
	expireQ := s.getQueryBuilder().
		Update(agentProviderAuthAttemptsTable).
		Set("state", "expired").
		Set("challengeciphertext", nil).
		Set("errorcode", providerAuthExpiredErrorCode).
		Set("errormessage", providerAuthExpiredErrorMsg).
		Set("updateat", nowMillis).
		Set("terminalat", nowMillis).
		Where(sq.Eq{
			"environmentid": cp.EnvironmentId,
			"driverkind":    string(cp.DriverKind),
			"instancekey":   cp.InstanceKey,
		}).
		Where(sq.NotEq{"state": providerAuthTerminalStates}).
		Where(sq.Gt{"expiresat": 0}).
		Where(sq.LtOrEq{"expiresat": nowMillis})
	if _, err = tx.ExecBuilder(expireQ); err != nil {
		return nil, false, errors.Wrap(err, "failed to expire stale provider auth attempts before reserve")
	}

	if retentionCutoffMillis > 0 {
		purgeQ := s.getQueryBuilder().
			Delete(agentProviderAuthAttemptsTable).
			Where(sq.Eq{"environmentid": cp.EnvironmentId}).
			Where(sq.Eq{"state": providerAuthTerminalStates}).
			Where(sq.Gt{"terminalat": 0}).
			Where(sq.Lt{"terminalat": retentionCutoffMillis})
		if _, err = tx.ExecBuilder(purgeQ); err != nil {
			return nil, false, errors.Wrap(err, "failed to purge expired terminal provider auth attempts")
		}
	}

	insertQ := s.getQueryBuilder().
		Insert(agentProviderAuthAttemptsTable).
		Columns(
			"id",
			"owneruserid",
			"sessionid",
			"environmentid",
			"providerinstanceid",
			"driverkind",
			"instancekey",
			"method",
			"connectednodeid",
			"conngen",
			"state",
			"challengeciphertext",
			"expiresat",
			"verificationstatus",
			"errorcode",
			"errormessage",
			"createat",
			"updateat",
			"terminalat",
		).
		Values(
			cp.Id,
			cp.OwnerUserId,
			cp.SessionId,
			cp.EnvironmentId,
			cp.ProviderInstanceId,
			string(cp.DriverKind),
			cp.InstanceKey,
			string(cp.Method),
			cp.ConnectedNodeId,
			int64(cp.ConnGen),
			cp.State,
			cp.ChallengeCiphertext,
			cp.ExpiresAt,
			cp.VerificationStatus,
			cp.ErrorCode,
			cp.ErrorMessage,
			cp.CreateAt,
			cp.UpdateAt,
			cp.TerminalAt,
		).
		Suffix("ON CONFLICT DO NOTHING")

	res, err := tx.ExecBuilder(insertQ)
	if err != nil {
		return nil, false, errors.Wrapf(err, "failed to reserve provider auth attempt id=%s", cp.Id)
	}
	rows, rErr := res.RowsAffected()
	if rErr != nil {
		err = errors.Wrap(rErr, "failed to count reserved provider auth attempt rows")
		return nil, false, err
	}

	if err = tx.Commit(); err != nil {
		return nil, false, errors.Wrap(err, "commit_transaction")
	}
	if rows == 0 {
		return nil, false, nil
	}
	return cp, true, nil
}

func (s *SqlAgentHarnessStore) GetProviderAuthAttempt(rctx request.CTX, id string) (*model.AgentProviderAuthAttempt, error) {
	if id == "" {
		return nil, store.NewErrInvalidInput("AgentProviderAuthAttempt", "id", id)
	}
	q := s.providerAuthAttemptSelectQuery().Where(sq.Eq{"id": id})
	var row agentProviderAuthAttemptRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, q); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentProviderAuthAttempt", id)
		}
		return nil, errors.Wrapf(err, "failed to get provider auth attempt id=%s", id)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) GetActiveProviderAuthAttempt(rctx request.CTX, ownerUserID, sessionID, envID, providerInstanceID string, nowMillis int64) (*model.AgentProviderAuthAttempt, error) {
	if ownerUserID == "" || sessionID == "" || envID == "" || providerInstanceID == "" {
		return nil, store.NewErrNotFound("AgentProviderAuthAttempt", "")
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	q := s.providerAuthAttemptSelectQuery().
		Where(sq.Eq{
			"owneruserid":        ownerUserID,
			"sessionid":          sessionID,
			"environmentid":      envID,
			"providerinstanceid": providerInstanceID,
		}).
		Where(sq.NotEq{"state": providerAuthTerminalStates}).
		Where(sq.Or{
			sq.Eq{"expiresat": 0},
			sq.Gt{"expiresat": nowMillis},
		}).
		OrderBy("createat DESC").
		Limit(1)
	var row agentProviderAuthAttemptRow
	if err := s.DBXFromContext(rctx.Context()).GetBuilder(&row, q); err != nil {
		if err == sql.ErrNoRows {
			return nil, store.NewErrNotFound("AgentProviderAuthAttempt", providerInstanceID)
		}
		return nil, errors.Wrapf(err, "failed to get active provider auth attempt provider=%s", providerInstanceID)
	}
	return row.toModel(), nil
}

func (s *SqlAgentHarnessStore) UpdateProviderAuthAttempt(rctx request.CTX, attempt *model.AgentProviderAuthAttempt) (bool, error) {
	if attempt == nil || attempt.Id == "" {
		return false, store.NewErrInvalidInput("AgentProviderAuthAttempt", "id", attempt)
	}
	q := s.getQueryBuilder().
		Update(agentProviderAuthAttemptsTable).
		Set("state", attempt.State).
		Set("challengeciphertext", attempt.ChallengeCiphertext).
		Set("expiresat", attempt.ExpiresAt).
		Set("verificationstatus", attempt.VerificationStatus).
		Set("errorcode", attempt.ErrorCode).
		Set("errormessage", attempt.ErrorMessage).
		Set("updateat", attempt.UpdateAt).
		Set("terminalat", attempt.TerminalAt).
		Where(sq.Eq{"id": attempt.Id}).
		Where(sq.NotEq{"state": providerAuthTerminalStates})
	res, err := s.GetMaster().ExecBuilder(q)
	if err != nil {
		return false, errors.Wrapf(err, "failed to update provider auth attempt id=%s", attempt.Id)
	}
	rows, rErr := res.RowsAffected()
	if rErr != nil {
		return false, errors.Wrap(rErr, "failed to count updated provider auth attempt rows")
	}
	return rows > 0, nil
}

func (s *SqlAgentHarnessStore) DeleteProviderAuthAttempt(rctx request.CTX, id string) error {
	if id == "" {
		return store.NewErrInvalidInput("AgentProviderAuthAttempt", "id", id)
	}
	q := s.getQueryBuilder().
		Delete(agentProviderAuthAttemptsTable).
		Where(sq.Eq{"id": id})
	if _, err := s.GetMaster().ExecBuilder(q); err != nil {
		return errors.Wrapf(err, "failed to delete provider auth attempt id=%s", id)
	}
	return nil
}

func (s *SqlAgentHarnessStore) InvalidateProviderAuthAttemptsForEnv(rctx request.CTX, envID string, connectedNodeID string, onlyConnGen uint64, exceptConnGen uint64, nowMillis int64) (int64, error) {
	if envID == "" {
		return 0, store.NewErrInvalidInput("AgentProviderAuthAttempt", "environmentid", envID)
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	return s.invalidateProviderAuthAttemptsForEnvT(s.GetMaster(), envID, connectedNodeID, onlyConnGen, exceptConnGen, nowMillis)
}

// invalidateProviderAuthAttemptsForEnvT holds the SQL of InvalidateProviderAuthAttemptsForEnv so it
// can run on the master handle or inside a transaction (ReclaimStaleEnvironment). Callers validate inputs.
func (s *SqlAgentHarnessStore) invalidateProviderAuthAttemptsForEnvT(db sqlxExecutor, envID string, connectedNodeID string, onlyConnGen uint64, exceptConnGen uint64, nowMillis int64) (int64, error) {
	q := s.getQueryBuilder().
		Update(agentProviderAuthAttemptsTable).
		Set("state", "expired").
		Set("challengeciphertext", nil).
		Set("errorcode", providerAuthExpiredErrorCode).
		Set("errormessage", providerAuthExpiredErrorMsg).
		Set("updateat", nowMillis).
		Set("terminalat", nowMillis).
		Where(sq.Eq{"environmentid": envID}).
		Where(sq.NotEq{"state": providerAuthTerminalStates})

	if onlyConnGen > 0 {
		q = q.Where(sq.Eq{"conngen": int64(onlyConnGen)})
		if connectedNodeID != "" {
			q = q.Where(sq.Eq{"connectednodeid": connectedNodeID})
		}
	} else if exceptConnGen > 0 {
		if connectedNodeID != "" {
			q = q.Where(sq.Or{
				sq.NotEq{"connectednodeid": connectedNodeID},
				sq.NotEq{"conngen": int64(exceptConnGen)},
			})
		} else {
			q = q.Where(sq.NotEq{"conngen": int64(exceptConnGen)})
		}
	} else if connectedNodeID != "" {
		// Node-scoped invalidation (e.g. startup crash recovery): expire only this node's
		// abandoned attempts so another node's live takeover attempt is never touched.
		q = q.Where(sq.Eq{"connectednodeid": connectedNodeID})
	}

	res, err := db.ExecBuilder(q)
	if err != nil {
		return 0, errors.Wrapf(err, "failed to invalidate provider auth attempts for env=%s", envID)
	}
	rows, rErr := res.RowsAffected()
	if rErr != nil {
		return 0, errors.Wrap(rErr, "failed to count invalidated provider auth attempt rows")
	}
	return rows, nil
}

func (s *SqlAgentHarnessStore) ExpireStaleProviderAuthAttempts(rctx request.CTX, nowMillis int64, retentionCutoffMillis int64) (int64, error) {
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}

	expireQ := s.getQueryBuilder().
		Update(agentProviderAuthAttemptsTable).
		Set("state", "expired").
		Set("challengeciphertext", nil).
		Set("errorcode", providerAuthExpiredErrorCode).
		Set("errormessage", providerAuthExpiredErrorMsg).
		Set("updateat", nowMillis).
		Set("terminalat", nowMillis).
		Where(sq.NotEq{"state": providerAuthTerminalStates}).
		Where(sq.Gt{"expiresat": 0}).
		Where(sq.LtOrEq{"expiresat": nowMillis})
	res, err := s.GetMaster().ExecBuilder(expireQ)
	if err != nil {
		return 0, errors.Wrap(err, "failed to expire stale provider auth attempts")
	}
	expiredRows, rErr := res.RowsAffected()
	if rErr != nil {
		return 0, errors.Wrap(rErr, "failed to count expired provider auth attempts")
	}

	if retentionCutoffMillis > 0 {
		purgeQ := s.getQueryBuilder().
			Delete(agentProviderAuthAttemptsTable).
			Where(sq.Eq{"state": providerAuthTerminalStates}).
			Where(sq.Gt{"terminalat": 0}).
			Where(sq.Lt{"terminalat": retentionCutoffMillis})
		if _, err := s.GetMaster().ExecBuilder(purgeQ); err != nil {
			return expiredRows, errors.Wrap(err, "failed to purge old terminal provider auth attempts")
		}
	}

	return expiredRows, nil
}
