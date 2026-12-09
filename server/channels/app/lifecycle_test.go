// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestLifecycleTransitions(t *testing.T) {
	s := &Server{}

	// Given a fresh server
	assert.Equal(t, LifecycleStarting, s.LifecycleState())

	// When it becomes ready
	s.markReady()
	assert.Equal(t, LifecycleReady, s.LifecycleState())

	// When draining begins, only the first call reports the transition
	assert.True(t, s.BeginDraining())
	assert.Equal(t, LifecycleDraining, s.LifecycleState())
	assert.False(t, s.BeginDraining())

	// markReady never un-drains
	s.markReady()
	assert.Equal(t, LifecycleDraining, s.LifecycleState())

	// Draining may begin straight from starting
	s2 := &Server{}
	prev, transitioned := s2.beginDrainingFrom()
	assert.Equal(t, LifecycleStarting, prev)
	assert.True(t, transitioned)
	assert.Equal(t, LifecycleDraining, s2.LifecycleState())
	prev, transitioned = s2.beginDrainingFrom()
	assert.Equal(t, LifecycleDraining, prev)
	assert.False(t, transitioned)
	s2.markReady()
	assert.Equal(t, LifecycleDraining, s2.LifecycleState())

	assert.Equal(t, "starting", LifecycleStarting.String())
	assert.Equal(t, "ready", LifecycleReady.String())
	assert.Equal(t, "draining", LifecycleDraining.String())
}
