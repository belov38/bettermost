// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package localcachelayer

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest/mocks"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

func TestRoleStore(t *testing.T) {
	StoreTestWithSqlStore(t, storetest.TestRoleStore)
}

func TestRoleStoreCache(t *testing.T) {
	fakeRole := model.Role{Id: "123", Name: "role-name"}
	logger := mlog.CreateConsoleTestLogger(t)
	rctx := request.TestContext(t)

	t.Run("first call not cached, second cached and returning same data", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		role, err := cachedStore.Role().GetByName(rctx, "role-name")
		require.NoError(t, err)
		assert.Equal(t, role, &fakeRole)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
		require.NoError(t, err)
		assert.Equal(t, role, &fakeRole)
		cachedStore.Role().GetByName(rctx, "role-name")
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
	})

	t.Run("first call not cached, save, and then not cached again", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		_, err = cachedStore.Role().GetByName(rctx, "role-name")
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
		_, err = cachedStore.Role().Save(&fakeRole)
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "Save", 1)
		_, err = cachedStore.Role().GetByName(rctx, "role-name")
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 2)
	})

	t.Run("first call not cached, save preserving unknown permissions, and then not cached again", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		_, err = cachedStore.Role().GetByName(rctx, "role-name")
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
		_, err = cachedStore.Role().SavePreservingUnknownPermissions(&fakeRole)
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "SavePreservingUnknownPermissions", 1)
		_, err = cachedStore.Role().GetByName(rctx, "role-name")
		require.NoError(t, err)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 2)
	})

	t.Run("first call not cached, delete, and then not cached again", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		cachedStore.Role().GetByName(rctx, "role-name")
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
		cachedStore.Role().Delete("123")
		cachedStore.Role().GetByName(rctx, "role-name")
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 2)
	})

	t.Run("first call not cached, permanent delete all, and then not cached again", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		cachedStore.Role().GetByName(rctx, "role-name")
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 1)
		cachedStore.Role().PermanentDeleteAll()
		cachedStore.Role().GetByName(rctx, "role-name")
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByName", 2)
	})
}

func TestRoleStoreGetByNamesCache(t *testing.T) {
	fakeRole := model.Role{Id: "123", Name: "role-name"}
	fakeRole2 := model.Role{Id: "456", Name: "role-name2"}
	logger := mlog.CreateConsoleTestLogger(t)

	t.Run("first call not cached, second cached and returning same data", func(t *testing.T) {
		mockStore := getMockStore(t)
		mockCacheProvider := getMockCacheProvider()
		cachedStore, err := NewLocalCacheLayer(mockStore, nil, nil, mockCacheProvider, logger)
		require.NoError(t, err)

		roles, err := cachedStore.Role().GetByNames([]string{"role-name"})
		require.NoError(t, err)
		assert.Equal(t, roles[0], &fakeRole)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByNames", 1)

		roles, err = cachedStore.Role().GetByNames([]string{"role-name"})
		require.NoError(t, err)
		assert.Equal(t, roles[0], &fakeRole)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByNames", 1)

		roles, err = cachedStore.Role().GetByNames([]string{"role-name", "role-name2"})
		require.NoError(t, err)
		assert.ElementsMatch(t, []*model.Role{&fakeRole, &fakeRole2}, roles)
		mockStore.Role().(*mocks.RoleStore).AssertNumberOfCalls(t, "GetByNames", 2)
	})
}

type failOnSendCluster struct {
	einterfaces.ClusterInterface
	t *testing.T
}

func (f *failOnSendCluster) RegisterClusterMessageHandler(_ model.ClusterEvent, _ einterfaces.ClusterMessageHandler) {
}

func (f *failOnSendCluster) SendClusterMessage(msg *model.ClusterMessage) {
	f.t.Errorf("InvalidateLocal must not broadcast cluster messages, got event %q", msg.Event)
}

func TestInvalidateLocalPurgesRoleCachesWithoutClusterBroadcast(t *testing.T) {
	logger := mlog.CreateConsoleTestLogger(t)
	rctx := request.TestContext(t)

	mockStore := getMockStore(t)
	mockRoleStore := mockStore.Role().(*mocks.RoleStore)
	mockRoleStore.On("ChannelHigherScopedPermissions", []string{"role-name"}).Return(map[string]*model.RolePermissions{
		"role-name": {RoleID: "123", Permissions: []string{"create_post"}},
	}, nil)

	clusterStub := &failOnSendCluster{t: t}
	cachedStore, err := NewLocalCacheLayer(mockStore, nil, clusterStub, getMockCacheProvider(), logger)
	require.NoError(t, err)

	// Populate both roleCache and rolePermissionsCache.
	_, err = cachedStore.Role().GetByName(rctx, "role-name")
	require.NoError(t, err)
	_, err = cachedStore.Role().GetByName(rctx, "role-name")
	require.NoError(t, err)
	mockRoleStore.AssertNumberOfCalls(t, "GetByName", 1)

	_, err = cachedStore.Role().ChannelHigherScopedPermissions([]string{"role-name"})
	require.NoError(t, err)
	_, err = cachedStore.Role().ChannelHigherScopedPermissions([]string{"role-name"})
	require.NoError(t, err)
	mockRoleStore.AssertNumberOfCalls(t, "ChannelHigherScopedPermissions", 1)

	// Verify value receiver satisfies interface{ InvalidateLocal() } (matching ps.Store).
	var st store.Store = cachedStore
	invalidator, ok := st.(interface{ InvalidateLocal() })
	require.True(t, ok, "LocalCacheStore value must satisfy interface{ InvalidateLocal() }")
	invalidator.InvalidateLocal()

	// Subsequent reads must miss cache and hit backing store without broadcasting.
	_, err = cachedStore.Role().GetByName(rctx, "role-name")
	require.NoError(t, err)
	mockRoleStore.AssertNumberOfCalls(t, "GetByName", 2)

	_, err = cachedStore.Role().ChannelHigherScopedPermissions([]string{"role-name"})
	require.NoError(t, err)
	mockRoleStore.AssertNumberOfCalls(t, "ChannelHigherScopedPermissions", 2)
}
