// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"testing"
	"time"

	sq "github.com/mattermost/squirrel"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
)

func TestAgentHarnessStore(t *testing.T) {
	StoreTest(t, storetest.TestAgentHarnessStore)
}

// TestAgentHarnessStoreStaleOwnerReclaimRowLock lives in sqlstore (not storetest) because it
// needs a raw transaction to hold the same row lock ReclaimStaleEnvironment takes (S24).
func TestAgentHarnessStoreStaleOwnerReclaimRowLock(t *testing.T) {
	StoreTestWithSqlStore(t, func(t *testing.T, rctx request.CTX, ss store.Store, s storetest.SqlStore) {
		t.Run("concurrent_claim_blocks_until_commit", func(t *testing.T) {
			hs := ss.AgentHarness()
			sqlStore := s.(*StoreTestWrapper).orig

			// Given E stale-owned by ghost
			now := model.GetMillis()
			old := now - 300_000
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				ProvisionerKind: model.AgentProvisionerK8s,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "ghost",
				LastHeartbeatAt: old,
				CreateAt:        old,
			})
			require.NoError(t, err)

			// And a reclaim-style transaction holding the fenced FOR UPDATE row lock on E
			tx, err := sqlStore.GetMaster().Begin()
			require.NoError(t, err)
			committed := false
			defer func() {
				if !committed {
					_ = tx.Rollback()
				}
			}()
			var lockedID string
			lockQuery := sqlStore.getQueryBuilder().
				Select("id").
				From(agentEnvironmentsTable).
				Where(sq.Eq{"id": env.Id, "deleteat": 0, "connectednodeid": "ghost"}).
				Where(sq.Expr("GREATEST(lastheartbeatat, updateat) < ?", now-90_000)).
				Suffix("FOR UPDATE")
			require.NoError(t, tx.GetBuilder(&lockedID, lockQuery))
			require.Equal(t, env.Id, lockedID)

			// When pod B's claim UPDATE arrives
			claimHeartbeat := model.GetMillis()
			claimDone := make(chan error, 1)
			go func() {
				claimDone <- hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusWaking, "B", claimHeartbeat)
			}()

			// Then it waits on the row lock
			select {
			case err := <-claimDone:
				t.Fatalf("claim returned while the reclaim lock was held: err=%v", err)
			case <-time.After(200 * time.Millisecond):
			}

			// And proceeds once the lock holder commits, leaving E owned by B with a fresh heartbeat
			require.NoError(t, tx.Commit())
			committed = true
			select {
			case err := <-claimDone:
				require.NoError(t, err)
			case <-time.After(10 * time.Second):
				t.Fatal("claim did not complete after the reclaim lock was released")
			}

			got, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			assert.Equal(t, "B", got.ConnectedNodeId)
			assert.Equal(t, model.AgentEnvStatusWaking, got.Status)
			assert.Equal(t, claimHeartbeat, got.LastHeartbeatAt)
		})
	})
}
