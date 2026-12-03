// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package enterprise

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLicenseCheckerAllowsEverything(t *testing.T) {
	// Bettermost has no license gating: every feature is enabled,
	// whatever license the server reports (including none).
	e := NewLicenseChecker(nil)

	require.True(t, e.RecordingsAllowed())
	require.True(t, e.TranscriptionsAllowed())
	require.True(t, e.SIPOutboundAllowed())
	require.True(t, e.HostControlsAllowed())
	require.True(t, e.GroupCallsAllowed())
}
