// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import "sync/atomic"

// LifecycleState describes where the server is in its start/serve/shutdown cycle.
type LifecycleState int32

const (
	// LifecycleStarting is the zero value: the server has not finished starting.
	LifecycleStarting LifecycleState = iota
	// LifecycleReady means the server is up and accepting traffic.
	LifecycleReady
	// LifecycleDraining means shutdown has begun; readiness probes must fail.
	LifecycleDraining
)

func (l LifecycleState) String() string {
	switch l {
	case LifecycleStarting:
		return "starting"
	case LifecycleReady:
		return "ready"
	case LifecycleDraining:
		return "draining"
	default:
		return "unknown"
	}
}

// LifecycleState returns the current lifecycle state of the server.
func (s *Server) LifecycleState() LifecycleState {
	return LifecycleState(atomic.LoadInt32(&s.lifecycleState))
}

// LifecycleState returns the current lifecycle state of the server.
func (a *App) LifecycleState() LifecycleState {
	return a.Srv().LifecycleState()
}

// markReady moves the server from starting to ready. It never un-drains.
func (s *Server) markReady() {
	atomic.CompareAndSwapInt32(&s.lifecycleState, int32(LifecycleStarting), int32(LifecycleReady))
}

// BeginDraining moves the server to draining. It returns true only for the
// call that performs the transition.
func (s *Server) BeginDraining() bool {
	_, transitioned := s.beginDrainingFrom()
	return transitioned
}

// beginDrainingFrom moves the server to draining, returning the state prior to
// the transition and whether this call performed the transition.
func (s *Server) beginDrainingFrom() (LifecycleState, bool) {
	prev := LifecycleState(atomic.SwapInt32(&s.lifecycleState, int32(LifecycleDraining)))
	return prev, prev != LifecycleDraining
}
