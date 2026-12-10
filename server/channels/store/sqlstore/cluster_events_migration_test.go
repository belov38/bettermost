// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"database/sql"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
)

func TestClusterEventsMigration(t *testing.T) {
	logger := mlog.CreateTestLogger(t)

	settings := storetest.MakeSqlSettings(model.DatabaseDriverPostgres)
	t.Cleanup(func() {
		storetest.CleanupSqlSettings(settings)
	})

	store, err := New(*settings, logger, nil)
	require.NoError(t, err)
	t.Cleanup(func() {
		store.Close()
	})

	assertTableAndIndexExist := func(t *testing.T) {
		t.Helper()

		var relPersistence string
		err := store.GetMaster().Get(&relPersistence, `
			SELECT c.relpersistence::text
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = current_schema() AND c.relname = 'clusterevents'
		`)
		require.NoError(t, err, "clusterevents table should exist")
		assert.Equal(t, "u", relPersistence, "clusterevents must be an UNLOGGED table")

		type colInfo struct {
			ColumnName string        `db:"column_name"`
			DataType   string        `db:"data_type"`
			MaxLen     sql.NullInt64 `db:"character_maximum_length"`
			IsNullable string        `db:"is_nullable"`
		}
		var cols []colInfo
		err = store.GetMaster().Select(&cols, `
			SELECT column_name, data_type, character_maximum_length, is_nullable
			FROM information_schema.columns
			WHERE table_schema = current_schema() AND table_name = 'clusterevents'
			ORDER BY ordinal_position
		`)
		require.NoError(t, err)
		require.Equal(t, []colInfo{
			{ColumnName: "id", DataType: "character varying", MaxLen: sql.NullInt64{Int64: 36, Valid: true}, IsNullable: "NO"},
			{ColumnName: "clustername", DataType: "character varying", MaxLen: sql.NullInt64{Int64: 64, Valid: true}, IsNullable: "NO"},
			{ColumnName: "sourceid", DataType: "character varying", MaxLen: sql.NullInt64{Int64: 128, Valid: true}, IsNullable: "NO"},
			{ColumnName: "payload", DataType: "bytea", MaxLen: sql.NullInt64{}, IsNullable: "NO"},
			{ColumnName: "createat", DataType: "bigint", MaxLen: sql.NullInt64{}, IsNullable: "NO"},
		}, cols)

		var indexCount int
		err = store.GetMaster().Get(&indexCount, `
			SELECT COUNT(*)
			FROM pg_indexes
			WHERE schemaname = current_schema()
			  AND tablename = 'clusterevents'
			  AND indexname = 'idx_clusterevents_createat'
		`)
		require.NoError(t, err)
		assert.Equal(t, 1, indexCount, "idx_clusterevents_createat index should exist")
	}

	assertTableAndIndexExist(t)

	upSQL := readMigrationSQL(t, "000251_create_cluster_events.up.sql")
	downSQL := readMigrationSQL(t, "000251_create_cluster_events.down.sql")

	// Re-executing up.sql must be idempotent.
	_, err = store.GetMaster().ExecNoTimeout(upSQL)
	require.NoError(t, err)
	assertTableAndIndexExist(t)

	// Executing down.sql must drop both index and table.
	_, err = store.GetMaster().ExecNoTimeout(downSQL)
	require.NoError(t, err)

	var tableCount int
	err = store.GetMaster().Get(&tableCount, `
		SELECT COUNT(*)
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema() AND c.relname = 'clusterevents'
	`)
	require.NoError(t, err)
	assert.Equal(t, 0, tableCount, "clusterevents table should be dropped after down migration")

	var indexCount int
	err = store.GetMaster().Get(&indexCount, `
		SELECT COUNT(*)
		FROM pg_indexes
		WHERE schemaname = current_schema() AND indexname = 'idx_clusterevents_createat'
	`)
	require.NoError(t, err)
	assert.Equal(t, 0, indexCount, "idx_clusterevents_createat index should be dropped after down migration")

	// Re-executing up.sql must recreate both cleanly.
	_, err = store.GetMaster().ExecNoTimeout(upSQL)
	require.NoError(t, err)
	assertTableAndIndexExist(t)
}
