// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package searchlayer_test

import (
	"testing"

	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/searchlayer"
	storemocks "github.com/mattermost/mattermost/server/v8/channels/store/storetest/mocks"
	"github.com/mattermost/mattermost/server/v8/platform/services/searchengine"
	"github.com/mattermost/mattermost/server/v8/platform/services/searchengine/mocks"
)

func TestSearchPostStoreUpdateIfUnmodified(t *testing.T) {
	setup := func(t *testing.T) (*searchlayer.SearchStore, *storemocks.PostStore, *storemocks.ChannelStore, *mocks.SearchEngineInterface) {
		t.Helper()
		cfg := &model.Config{}
		cfg.SetDefaults()

		postStore := &storemocks.PostStore{}
		channelStore := &storemocks.ChannelStore{}
		baseStore := &storemocks.Store{}
		baseStore.On("Post").Return(postStore)
		baseStore.On("Channel").Return(channelStore)
		baseStore.On("FileInfo").Return(&storemocks.FileInfoStore{})
		baseStore.On("Team").Return(&storemocks.TeamStore{})
		baseStore.On("User").Return(&storemocks.UserStore{})

		es := &mocks.SearchEngineInterface{}
		es.On("IsActive").Return(true)
		es.On("IsHealthy").Return(true)
		es.On("IsIndexingEnabled").Return(true).Maybe()
		es.On("IsSearchEnabled").Return(true).Maybe()
		es.On("IsIndexingSync").Return(true).Maybe()
		es.On("RefreshIndexes", mock.Anything).Return(nil).Maybe()
		es.On("GetName").Return("mock").Maybe()

		broker := searchengine.NewBroker(cfg)
		broker.ElasticsearchEngine = es

		return searchlayer.NewSearchLayer(baseStore, broker, cfg), postStore, channelStore, es
	}

	ch := &model.Channel{Id: model.NewId(), TeamId: model.NewId()}
	oldPost := &model.Post{Id: model.NewId(), ChannelId: ch.Id, Message: "prefix", UpdateAt: 100}
	newPost := &model.Post{Id: oldPost.Id, ChannelId: ch.Id, Message: "prefix + tail", UpdateAt: 200}

	t.Run("indexes post exactly once when conditional update succeeds", func(t *testing.T) {
		layer, postStore, channelStore, es := setup(t)
		postStore.On("UpdateIfUnmodified", mock.Anything, newPost, oldPost, int64(100), true).Return(newPost, nil)
		channelStore.On("Get", ch.Id, true).Return(ch, nil)
		es.On("IndexPost", newPost, ch.TeamId, "").Return(nil).Once()

		got, err := layer.Post().UpdateIfUnmodified(request.TestContext(t), newPost, oldPost, 100, true)
		require.NoError(t, err)
		require.Equal(t, newPost, got)

		es.AssertNumberOfCalls(t, "IndexPost", 1)
	})

	t.Run("does not index post when conditional update returns conflict", func(t *testing.T) {
		layer, postStore, _, es := setup(t)
		conflictErr := store.NewErrConflict("Post", nil, "post updateat modified concurrently")
		postStore.On("UpdateIfUnmodified", mock.Anything, newPost, oldPost, int64(100), true).Return(nil, conflictErr)

		_, err := layer.Post().UpdateIfUnmodified(request.TestContext(t), newPost, oldPost, 100, true)
		require.ErrorIs(t, err, conflictErr)

		es.AssertNotCalled(t, "IndexPost", mock.Anything, mock.Anything, mock.Anything)
	})
}
