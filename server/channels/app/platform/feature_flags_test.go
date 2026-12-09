// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestShouldSyncFeatureFlags(t *testing.T) {
	assert.False(t, shouldSyncFeatureFlags(""))
	assert.True(t, shouldSyncFeatureFlags("key"))
}
