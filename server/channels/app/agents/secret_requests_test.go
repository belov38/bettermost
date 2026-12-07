// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

func TestSecretRequest_SubmitAndOneUseConsume(t *testing.T) {
	mgr := NewSecretRequestManager()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	const secretVal = "sk_live_super_secret_9876543210_do_not_leak"

	req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_1",
		RunID:       "run_1",
		OwnerUserID: "user_alice",
		Title:       "Stripe API Key",
		Description: "Needed to verify recent invoices.",
		FieldLabel:  "Secret key",
		Placeholder: "sk_live_...",
		SecretName:  "STRIPE_API_KEY",
	})
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(req.ID, SecretRequestIDPrefix))
	assert.Equal(t, SecretRequestStatePending, req.State)
	assert.Equal(t, "Secret key", req.FieldLabel)

	// Pending list visible ONLY to owner.
	pendingAlice, err := mgr.ListPendingForUser(nil, "thread_1", "user_alice")
	require.NoError(t, err)
	require.Len(t, pendingAlice, 1)
	assert.Equal(t, req.ID, pendingAlice[0].ID)

	// Teammate in the same thread/channel sees NOTHING.
	pendingBob, err := mgr.ListPendingForUser(nil, "thread_1", "user_bob")
	require.NoError(t, err)
	assert.Empty(t, pendingBob)

	// Other thread sees NOTHING even for Alice.
	pendingOther, err := mgr.ListPendingForUser(nil, "thread_other", "user_alice")
	require.NoError(t, err)
	assert.Empty(t, pendingOther)

	// Submit as owner.
	submitOutcome, err := mgr.SubmitSecret(nil, req.ID, "user_alice", secretVal)
	require.NoError(t, err)
	assert.Equal(t, SecretRequestStateSubmitted, submitOutcome.Status)
	assert.True(t, strings.HasPrefix(submitOutcome.SecretRef, SecretRefPrefix))
	assert.Equal(t, "STRIPE_API_KEY", submitOutcome.SecretName)

	// Waiter receives outcome with secretRef and NEVER the plaintext secret.
	select {
	case outcome := <-waitCh:
		assert.Equal(t, SecretRequestStateSubmitted, outcome.Status)
		assert.Equal(t, submitOutcome.SecretRef, outcome.SecretRef)
		assert.Equal(t, "STRIPE_API_KEY", outcome.SecretName)
		encoded, encErr := json.Marshal(outcome)
		require.NoError(t, encErr)
		assert.NotContains(t, string(encoded), secretVal)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for secret request outcome")
	}

	// No longer pending.
	pendingAfter, err := mgr.ListPendingForUser(nil, "thread_1", "user_alice")
	require.NoError(t, err)
	assert.Empty(t, pendingAfter)

	// Double submit is rejected.
	_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", "another_secret")
	assert.ErrorIs(t, err, ErrSecretRequestAlreadyResolved)

	// Verify ciphertext in RAM does not contain plaintext.
	mgr.mu.Lock()
	stored := mgr.secrets[submitOutcome.SecretRef]
	require.NotNil(t, stored)
	assert.False(t, bytes.Contains(stored.ciphertext, []byte(secretVal)), "ciphertext in RAM must never contain plaintext")
	mgr.mu.Unlock()

	// Wrong owner or wrong thread cannot consume AND does not burn Alice's ref.
	_, err = mgr.ConsumeSecretRef(nil, submitOutcome.SecretRef, "thread_1", "user_bob")
	assert.ErrorIs(t, err, ErrSecretRefUnavailable)
	_, err = mgr.ConsumeSecretRef(nil, submitOutcome.SecretRef, "thread_other", "user_alice")
	assert.ErrorIs(t, err, ErrSecretRefUnavailable)

	// Invalid ref format rejected.
	_, err = mgr.ConsumeSecretRef(nil, "not_a_ref", "thread_1", "user_alice")
	assert.ErrorIs(t, err, ErrSecretRefInvalid)

	// First valid consumption succeeds and returns exact plaintext.
	consumed, err := mgr.ConsumeSecretRef(nil, submitOutcome.SecretRef, "thread_1", "user_alice")
	require.NoError(t, err)
	assert.Equal(t, secretVal, consumed)

	// Strictly one-use: second consumption MUST fail.
	_, err = mgr.ConsumeSecretRef(nil, submitOutcome.SecretRef, "thread_1", "user_alice")
	assert.ErrorIs(t, err, ErrSecretRefUnavailable)
}

func TestSecretRequest_OwnershipIsolation(t *testing.T) {
	mgr := NewSecretRequestManager()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_shared",
		RunID:       "run_shared",
		OwnerUserID: "user_owner",
		Title:       "HubSpot Token",
		SecretName:  "HUBSPOT_TOKEN",
	})
	require.NoError(t, err)

	// Another user cannot see, submit, or decline the request.
	pendingAttacker, err := mgr.ListPendingForUser(nil, "thread_shared", "user_attacker")
	require.NoError(t, err)
	assert.Empty(t, pendingAttacker)

	_, err = mgr.SubmitSecret(nil, req.ID, "user_attacker", "injected_key")
	assert.ErrorIs(t, err, ErrSecretRequestForbidden)

	err = mgr.DeclineRequest(nil, req.ID, "user_attacker")
	assert.ErrorIs(t, err, ErrSecretRequestForbidden)

	// Request MUST still be pending for the real owner.
	pending, err := mgr.ListPendingForUser(nil, "thread_shared", "user_owner")
	require.NoError(t, err)
	require.Len(t, pending, 1)
	assert.Equal(t, req.ID, pending[0].ID)

	// Owner can still submit successfully.
	outcome, err := mgr.SubmitSecret(nil, req.ID, "user_owner", "pat-real-owner-secret")
	require.NoError(t, err)
	waited := <-waitCh
	assert.Equal(t, SecretRequestStateSubmitted, waited.Status)
	assert.Equal(t, outcome.SecretRef, waited.SecretRef)
}

func TestSecretRequest_Decline(t *testing.T) {
	mgr := NewSecretRequestManager()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_2",
		RunID:       "run_2",
		OwnerUserID: "user_alice",
		Title:       "Database Password",
		SecretName:  "DB_PASSWORD",
	})
	require.NoError(t, err)

	require.NoError(t, mgr.DeclineRequest(nil, req.ID, "user_alice"))

	select {
	case outcome := <-waitCh:
		assert.Equal(t, SecretRequestStateDeclined, outcome.Status)
		assert.Empty(t, outcome.SecretRef)
		assert.Equal(t, "DB_PASSWORD", outcome.SecretName)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for decline outcome")
	}

	pending, err := mgr.ListPendingForUser(nil, "thread_2", "user_alice")
	require.NoError(t, err)
	assert.Empty(t, pending)
	_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", "too_late")
	assert.ErrorIs(t, err, ErrSecretRequestAlreadyResolved)
	assert.ErrorIs(t, mgr.DeclineRequest(nil, req.ID, "user_alice"), ErrSecretRequestAlreadyResolved)
}

func TestSecretRequest_TTLExpirationAndContextCancel(t *testing.T) {
	t.Run("pending request TTL expires waiter and rejects late submit", func(t *testing.T) {
		mgr := NewSecretRequestManager(WithSecretRequestDefaultTTL(40 * time.Millisecond))
		req, waitCh, err := mgr.CreateRequest(context.Background(), CreateSecretRequestParams{
			ThreadID:    "thread_ttl",
			RunID:       "run_ttl",
			OwnerUserID: "user_alice",
			Title:       "API Key",
			SecretName:  "API_KEY",
		})
		require.NoError(t, err)

		select {
		case outcome := <-waitCh:
			assert.Equal(t, SecretRequestStateExpired, outcome.Status)
			assert.Empty(t, outcome.SecretRef)
		case <-time.After(2 * time.Second):
			t.Fatal("expected request to expire")
		}

		pending, err := mgr.ListPendingForUser(nil, "thread_ttl", "user_alice")
		require.NoError(t, err)
		assert.Empty(t, pending)
		_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", "late_secret")
		assert.ErrorIs(t, err, ErrSecretRequestExpired)
	})

	t.Run("context cancel unblocks waiter and invalidates request", func(t *testing.T) {
		mgr := NewSecretRequestManager()
		ctx, cancel := context.WithCancel(context.Background())

		req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ctx",
			RunID:       "run_ctx",
			OwnerUserID: "user_alice",
			Title:       "Webhook Secret",
			SecretName:  "WEBHOOK_SECRET",
		})
		require.NoError(t, err)

		cancel()

		select {
		case outcome := <-waitCh:
			assert.Equal(t, SecretRequestStateExpired, outcome.Status)
			assert.Empty(t, outcome.SecretRef)
		case <-time.After(2 * time.Second):
			t.Fatal("expected context cancel to unblock waiter")
		}

		_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", "late_secret")
		assert.ErrorIs(t, err, ErrSecretRequestExpired)
	})

	t.Run("secretRef TTL expiration wipes encrypted secret", func(t *testing.T) {
		var nowMu sync.Mutex
		now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
		mgr := NewSecretRequestManager(
			WithSecretRequestClock(func() time.Time {
				nowMu.Lock()
				defer nowMu.Unlock()
				return now
			}),
			WithSecretRefTTL(5*time.Minute),
		)

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req, _, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ref_ttl",
			RunID:       "run_ref_ttl",
			OwnerUserID: "user_alice",
			Title:       "Token",
			SecretName:  "TOKEN",
		})
		require.NoError(t, err)

		outcome, err := mgr.SubmitSecret(nil, req.ID, "user_alice", "ephemeral_token_value")
		require.NoError(t, err)

		// Advance clock past secretRef TTL.
		nowMu.Lock()
		now = now.Add(6 * time.Minute)
		nowMu.Unlock()

		_, err = mgr.ConsumeSecretRef(nil, outcome.SecretRef, "thread_ref_ttl", "user_alice")
		assert.ErrorIs(t, err, ErrSecretRefExpired)

		// Entry must be deleted from RAM map after expiry.
		mgr.mu.Lock()
		_, exists := mgr.secrets[outcome.SecretRef]
		mgr.mu.Unlock()
		assert.False(t, exists)
	})
}

func TestSecretRequest_Concurrency(t *testing.T) {
	mgr := NewSecretRequestManager()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_conc",
		RunID:       "run_conc",
		OwnerUserID: "user_alice",
		Title:       "Concurrent Secret",
		SecretName:  "CONC_SECRET",
	})
	require.NoError(t, err)

	// 25 concurrent submitters: strictly 1 must succeed.
	const submitters = 25
	var submitSuccess atomic.Int32
	var winningRef atomic.Value
	var wg sync.WaitGroup
	wg.Add(submitters)
	for i := 0; i < submitters; i++ {
		go func(idx int) {
			defer wg.Done()
			res, subErr := mgr.SubmitSecret(nil, req.ID, "user_alice", fmt.Sprintf("secret_val_%d", idx))
			if subErr == nil {
				submitSuccess.Add(1)
				winningRef.Store(res.SecretRef)
			}
		}(i)
	}
	wg.Wait()
	assert.Equal(t, int32(1), submitSuccess.Load())

	outcome := <-waitCh
	ref := winningRef.Load().(string)
	assert.Equal(t, ref, outcome.SecretRef)

	// 25 concurrent consumers of the same one-use secretRef: strictly 1 must succeed.
	const consumers = 25
	var consumeSuccess atomic.Int32
	wg.Add(consumers)
	for i := 0; i < consumers; i++ {
		go func() {
			defer wg.Done()
			val, cErr := mgr.ConsumeSecretRef(nil, ref, "thread_conc", "user_alice")
			if cErr == nil && strings.HasPrefix(val, "secret_val_") {
				consumeSuccess.Add(1)
			}
		}()
	}
	wg.Wait()
	assert.Equal(t, int32(1), consumeSuccess.Load())
}

func TestSecretRequest_ValidationAndCancelRun(t *testing.T) {
	mgr := NewSecretRequestManager()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_val",
		RunID:       "run_val",
		OwnerUserID: "user_alice",
		Title:       "Key",
		SecretName:  "KEY",
	})
	require.NoError(t, err)

	// Empty / whitespace rejected.
	_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", "   \t\n ")
	assert.ErrorIs(t, err, ErrSecretRequestInvalidInput)

	// Oversized secret rejected.
	_, err = mgr.SubmitSecret(nil, req.ID, "user_alice", strings.Repeat("x", MaxSecretValueBytes+1))
	assert.ErrorIs(t, err, ErrSecretRequestTooLarge)

	// Canceling the run expires the pending request immediately.
	mgr.CancelRunRequests("run_val")
	outcome := <-waitCh
	assert.Equal(t, SecretRequestStateExpired, outcome.Status)
	pending, err := mgr.ListPendingForUser(nil, "thread_val", "user_alice")
	require.NoError(t, err)
	assert.Empty(t, pending)
}

func TestSecretRequest_MultiNodeHA(t *testing.T) {
	sharedStore := newMemHarnessStore()
	clusterKey := []byte("0123456789abcdef0123456789abcdef-shared-cluster-key")
	signerA, err := NewScopedTokenSignerWithKey(clusterKey, DefaultScopedRunTokenTTL)
	require.NoError(t, err)
	signerB, err := NewScopedTokenSignerWithKey(clusterKey, DefaultScopedRunTokenTTL)
	require.NoError(t, err)

	logger := mlog.CreateConsoleTestLogger(t)
	rctx := request.EmptyContext(logger)

	nodeA := NewSecretRequestManager(
		WithSecretRequestStore(sharedStore),
		WithSecretRequestSigner(signerA),
		WithSecretRequestPollInterval(20*time.Millisecond),
		WithSecretRequestLogger(logger),
	)
	nodeB := NewSecretRequestManager(
		WithSecretRequestStore(sharedStore),
		WithSecretRequestSigner(signerB),
		WithSecretRequestPollInterval(20*time.Millisecond),
		WithSecretRequestLogger(logger),
	)

	t.Run("Node A creates -> Node B lists & submits -> Node A wakes with secret_ref -> Node B consumes once", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		const rawSecret = "sk_live_ha_cross_node_secret_999"

		req, waitChA, createErr := nodeA.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ha_1",
			RunID:       "run_ha_1",
			OwnerUserID: "user_alice",
			Title:       "Stripe Key",
			Description: "Cross-node HA credential test",
			FieldLabel:  "API Key",
			SecretName:  "STRIPE_API_KEY",
		})
		require.NoError(t, createErr)

		// Node B lists pending requests -> sees Alice's request, NOT visible to Bob.
		pendingAliceB, listErr := nodeB.ListPendingForUser(rctx, "thread_ha_1", "user_alice")
		require.NoError(t, listErr)
		require.Len(t, pendingAliceB, 1)
		assert.Equal(t, req.ID, pendingAliceB[0].ID)

		pendingBobB, listErr := nodeB.ListPendingForUser(rctx, "thread_ha_1", "user_bob")
		require.NoError(t, listErr)
		assert.Empty(t, pendingBobB)

		// Non-owner submit on Node B is forbidden.
		_, subErr := nodeB.SubmitSecret(rctx, req.ID, "user_bob", "attacker")
		assert.ErrorIs(t, subErr, ErrSecretRequestForbidden)

		// Browser hits Node B to submit the secret.
		subOutcome, subErr := nodeB.SubmitSecret(rctx, req.ID, "user_alice", rawSecret)
		require.NoError(t, subErr)
		assert.Equal(t, SecretRequestStateSubmitted, subOutcome.Status)
		assert.True(t, strings.HasPrefix(subOutcome.SecretRef, SecretRefPrefix))

		// Verify DB row stores ONLY encrypted ciphertext (ZERO plaintext!).
		storedRow, getErr := sharedStore.GetSecretRequest(rctx, req.ID)
		require.NoError(t, getErr)
		assert.Equal(t, "submitted", storedRow.State)
		assert.NotEmpty(t, storedRow.Ciphertext)
		assert.False(t, bytes.Contains(storedRow.Ciphertext, []byte(rawSecret)), "stored ciphertext MUST NEVER contain plaintext")

		// Node A's blocked waiter wakes up via DB poll with the exact secretRef.
		select {
		case outcomeA := <-waitChA:
			assert.Equal(t, SecretRequestStateSubmitted, outcomeA.Status)
			assert.Equal(t, subOutcome.SecretRef, outcomeA.SecretRef)
			assert.Equal(t, "STRIPE_API_KEY", outcomeA.SecretName)
		case <-time.After(2 * time.Second):
			t.Fatal("Node A waiter did not wake up after Node B submitted secret")
		}

		// No longer pending on either node.
		pA, err := nodeA.ListPendingForUser(rctx, "thread_ha_1", "user_alice")
		require.NoError(t, err)
		assert.Empty(t, pA)
		pB, err := nodeB.ListPendingForUser(rctx, "thread_ha_1", "user_alice")
		require.NoError(t, err)
		assert.Empty(t, pB)

		// Duplicate submit on Node A rejected as already resolved.
		_, dupErr := nodeA.SubmitSecret(rctx, req.ID, "user_alice", "second_try")
		assert.ErrorIs(t, dupErr, ErrSecretRequestAlreadyResolved)

		// Wrong owner/thread consume on Node B fails without burning the ref.
		_, err = nodeB.ConsumeSecretRef(rctx, subOutcome.SecretRef, "thread_ha_1", "user_bob")
		assert.ErrorIs(t, err, ErrSecretRefUnavailable)
		_, err = nodeB.ConsumeSecretRef(rctx, subOutcome.SecretRef, "thread_other", "user_alice")
		assert.ErrorIs(t, err, ErrSecretRefUnavailable)

		// Node B consumes the secret_ref once -> decrypts exact plaintext using shared derived key!
		decrypted, err := nodeB.ConsumeSecretRef(rctx, subOutcome.SecretRef, "thread_ha_1", "user_alice")
		require.NoError(t, err)
		assert.Equal(t, rawSecret, decrypted)

		// DB row ciphertext & secretRef are atomically wiped after consumption.
		wipedRow, err := sharedStore.GetSecretRequest(rctx, req.ID)
		require.NoError(t, err)
		assert.Empty(t, wipedRow.Ciphertext)
		assert.Empty(t, wipedRow.SecretRef)
		assert.Greater(t, wipedRow.ConsumedAt, int64(0))

		// Second consume on BOTH Node A and Node B MUST fail!
		_, err = nodeB.ConsumeSecretRef(rctx, subOutcome.SecretRef, "thread_ha_1", "user_alice")
		assert.ErrorIs(t, err, ErrSecretRefUnavailable)
		_, err = nodeA.ConsumeSecretRef(rctx, subOutcome.SecretRef, "thread_ha_1", "user_alice")
		assert.ErrorIs(t, err, ErrSecretRefUnavailable)
	})

	t.Run("Node A creates -> Node B declines -> Node A wakes up declined", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		req, waitChA, createErr := nodeA.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ha_2",
			RunID:       "run_ha_2",
			OwnerUserID: "user_alice",
			Title:       "Token",
			SecretName:  "MY_TOKEN",
		})
		require.NoError(t, createErr)

		require.NoError(t, nodeB.DeclineRequest(rctx, req.ID, "user_alice"))

		select {
		case outcome := <-waitChA:
			assert.Equal(t, SecretRequestStateDeclined, outcome.Status)
			assert.Empty(t, outcome.SecretRef)
		case <-time.After(2 * time.Second):
			t.Fatal("Node A waiter did not wake up after Node B declined request")
		}
	})

	t.Run("Node A creates -> Node B cancels run -> Node A wakes up expired", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		_, waitChA, createErr := nodeA.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ha_3",
			RunID:       "run_ha_cancel",
			OwnerUserID: "user_alice",
			Title:       "Canceled Token",
			SecretName:  "CANCELED_TOKEN",
		})
		require.NoError(t, createErr)

		nodeB.CancelRunRequests("run_ha_cancel")

		select {
		case outcome := <-waitChA:
			assert.Equal(t, SecretRequestStateExpired, outcome.Status)
			assert.Empty(t, outcome.SecretRef)
		case <-time.After(2 * time.Second):
			t.Fatal("Node A waiter did not wake up after Node B canceled run")
		}
	})

	t.Run("ClusterSecret option derives deterministic key across nodes", func(t *testing.T) {
		store2 := newMemHarnessStore()
		n1 := NewSecretRequestManager(
			WithSecretRequestStore(store2),
			WithSecretRequestClusterSecret("shared-at-rest-encrypt-key-32bytes!"),
			WithSecretRequestPollInterval(20*time.Millisecond),
		)
		n2 := NewSecretRequestManager(
			WithSecretRequestStore(store2),
			WithSecretRequestClusterSecret("shared-at-rest-encrypt-key-32bytes!"),
			WithSecretRequestPollInterval(20*time.Millisecond),
		)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		req, waitCh, createErr := n1.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_cs",
			RunID:       "run_cs",
			OwnerUserID: "user_alice",
			Title:       "Cluster Secret",
			SecretName:  "CLUSTER_SECRET",
		})
		require.NoError(t, createErr)

		out, subErr := n2.SubmitSecret(rctx, req.ID, "user_alice", "secret-via-at-rest-key")
		require.NoError(t, subErr)

		waited := <-waitCh
		assert.Equal(t, out.SecretRef, waited.SecretRef)

		plain, cErr := n1.ConsumeSecretRef(rctx, waited.SecretRef, "thread_cs", "user_alice")
		require.NoError(t, cErr)
		assert.Equal(t, "secret-via-at-rest-key", plain)
	})

	t.Run("cross-node concurrent submit and consume allow strictly 1 winner", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		req, waitChA, createErr := nodeA.CreateRequest(ctx, CreateSecretRequestParams{
			ThreadID:    "thread_ha_conc",
			RunID:       "run_ha_conc",
			OwnerUserID: "user_alice",
			Title:       "Race Secret",
			SecretName:  "RACE_SECRET",
		})
		require.NoError(t, createErr)

		const workers = 20
		var submitWins atomic.Int32
		var winningRef atomic.Value
		var wg sync.WaitGroup
		wg.Add(workers)
		for i := 0; i < workers; i++ {
			mgr := nodeA
			if i%2 == 1 {
				mgr = nodeB
			}
			go func(idx int, m *SecretRequestManager) {
				defer wg.Done()
				if res, err := m.SubmitSecret(rctx, req.ID, "user_alice", fmt.Sprintf("ha_secret_%d", idx)); err == nil {
					submitWins.Add(1)
					winningRef.Store(res.SecretRef)
				}
			}(i, mgr)
		}
		wg.Wait()
		assert.Equal(t, int32(1), submitWins.Load())

		outcome := <-waitChA
		ref := winningRef.Load().(string)
		assert.Equal(t, ref, outcome.SecretRef)

		var consumeWins atomic.Int32
		wg.Add(workers)
		for i := 0; i < workers; i++ {
			mgr := nodeA
			if i%2 == 1 {
				mgr = nodeB
			}
			go func(m *SecretRequestManager) {
				defer wg.Done()
				if val, err := m.ConsumeSecretRef(rctx, ref, "thread_ha_conc", "user_alice"); err == nil && strings.HasPrefix(val, "ha_secret_") {
					consumeWins.Add(1)
				}
			}(mgr)
		}
		wg.Wait()
		assert.Equal(t, int32(1), consumeWins.Load())
	})
}

type fakeSecretApplier struct {
	mu      sync.Mutex
	applied map[string]map[string]string // ownerUserID -> secretName -> plaintext
	calls   int
	err     error
}

func newFakeSecretApplier() *fakeSecretApplier {
	return &fakeSecretApplier{
		applied: make(map[string]map[string]string),
	}
}

func (f *fakeSecretApplier) CanApplySecretsDuringRun(_ request.CTX, _ string) (bool, string) {
	return true, ""
}

func (f *fakeSecretApplier) SyncEnvironmentSecrets(_ request.CTX, ownerUserID string, set map[string]string, del []string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.err != nil {
		return nil, f.err
	}
	if f.applied[ownerUserID] == nil {
		f.applied[ownerUserID] = make(map[string]string)
	}
	for k, v := range set {
		f.applied[ownerUserID][k] = v
	}
	for _, k := range del {
		delete(f.applied[ownerUserID], k)
	}
	keys := make([]string, 0, len(f.applied[ownerUserID]))
	for k := range f.applied[ownerUserID] {
		keys = append(keys, k)
	}
	return keys, nil
}

func TestSecretRequest_ApplySecretRefEndToEnd(t *testing.T) {
	sharedStore := newMemHarnessStore()
	clusterKey := []byte("apply-secret-ref-e2e-cluster-key-32b!")
	signer, err := NewScopedTokenSignerWithKey(clusterKey, DefaultScopedRunTokenTTL)
	require.NoError(t, err)
	logger := mlog.CreateConsoleTestLogger(t)
	rctx := request.EmptyContext(logger)

	mgr := NewSecretRequestManager(
		WithSecretRequestStore(sharedStore),
		WithSecretRequestSigner(signer),
		WithSecretRequestPollInterval(20*time.Millisecond),
		WithSecretRequestLogger(logger),
	)
	applier := newFakeSecretApplier()

	mcpSrv := NewMCPServer(MCPServerConfig{
		Store:  sharedStore,
		Signer: signer,
		Logger: logger,
	})
	mcpSrv.SetSecretRequestManager(mgr)
	mcpSrv.SetSecretApplier(applier)

	// Tool definition sanity check.
	applyDef := ApplySecretRefMCPToolDefinition()
	assert.Equal(t, ApplySecretRefMCPToolName, applyDef.Name)

	verifiedAlice := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_apply_1",
			ThreadID:    "thread_apply_1",
			OwnerUserID: "user_alice",
			ChannelID:   "chan_apply_1",
			Scopes:      DefaultScopedRunTokenScopes,
		},
	}
	const rawSecret = "sk_live_e2e_apply_secret_value_XYZ"

	// 1. Agent invokes request_secret (blocking in goroutine).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	callRctx := rctx.WithContext(ctx)

	reqDone := make(chan *jsonrpcResponse, 1)
	go func() {
		reqDone <- mcpSrv.HandleRequestSecretToolCall(
			callRctx,
			verifiedAlice,
			json.RawMessage(`1`),
			json.RawMessage(`{"secret_name":"STRIPE_API_KEY","title":"Stripe API Key","description":"Store for invoice checks"}`),
		)
	}()

	// 2. Owner sees pending card and submits secret.
	var pending []*SecretRequest
	require.Eventually(t, func() bool {
		var listErr error
		pending, listErr = mgr.ListPendingForUser(rctx, "thread_apply_1", "user_alice")
		return listErr == nil && len(pending) == 1
	}, 2*time.Second, 10*time.Millisecond)

	_, err = mgr.SubmitSecret(rctx, pending[0].ID, "user_alice", rawSecret)
	require.NoError(t, err)

	// 3. request_secret unblocks with secret_ref (and NEVER plaintext).
	reqResp := <-reqDone
	require.Nil(t, reqResp.Error)
	reqRes, ok := reqResp.Result.(mcpToolCallResult)
	require.True(t, ok)
	require.False(t, reqRes.IsError)
	require.Len(t, reqRes.Content, 1)
	assert.NotContains(t, reqRes.Content[0].Text, rawSecret)

	var reqPayload map[string]any
	require.NoError(t, json.Unmarshal([]byte(reqRes.Content[0].Text), &reqPayload))
	secretRef, ok := reqPayload["secret_ref"].(string)
	require.True(t, ok)
	require.True(t, strings.HasPrefix(secretRef, SecretRefPrefix))

	// 4. Read-only token is rejected without burning secret_ref.
	readOnly := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_apply_ro",
			ThreadID:    "thread_apply_1",
			OwnerUserID: "user_alice",
			Scopes:      []string{ScopeMCPRead},
		},
	}
	roResp := mcpSrv.HandleApplySecretRefToolCall(
		rctx,
		readOnly,
		json.RawMessage(`2`),
		json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":"STRIPE_API_KEY"}`, secretRef)),
	)
	require.Nil(t, roResp.Error)
	assert.True(t, roResp.Result.(mcpToolCallResult).IsError)

	// 5. Invalid env var keys & reserved keys are rejected without burning secret_ref.
	for _, badKey := range []string{"lowercase_key", "A", "BAD-KEY", "1INVALID", "KEY=VAL", strings.Repeat("A", 65)} {
		badResp := mcpSrv.HandleApplySecretRefToolCall(
			rctx,
			verifiedAlice,
			json.RawMessage(`3`),
			json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":%q}`, secretRef, badKey)),
		)
		require.NotNil(t, badResp.Error, "key %q must fail validation", badKey)
		assert.Equal(t, jsonrpcCodeInvalidParams, badResp.Error.Code)
	}
	for _, reservedKey := range []string{"BETTERMOST_RUNNER_TOKEN", "LD_PRELOAD"} {
		resResp := mcpSrv.HandleApplySecretRefToolCall(
			rctx,
			verifiedAlice,
			json.RawMessage(`4`),
			json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":%q}`, secretRef, reservedKey)),
		)
		require.Nil(t, resResp.Error, "reserved key %q should return tool error", reservedKey)
		assert.True(t, resResp.Result.(mcpToolCallResult).IsError)
	}

	// 6. Wrong thread / wrong owner cannot consume secret_ref and does NOT burn it.
	wrongThread := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_other",
			ThreadID:    "thread_other",
			OwnerUserID: "user_alice",
			Scopes:      DefaultScopedRunTokenScopes,
		},
	}
	wtResp := mcpSrv.HandleApplySecretRefToolCall(
		rctx,
		wrongThread,
		json.RawMessage(`5`),
		json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":"STRIPE_API_KEY"}`, secretRef)),
	)
	require.Nil(t, wtResp.Error)
	assert.True(t, wtResp.Result.(mcpToolCallResult).IsError)
	assert.Equal(t, 0, applier.calls)

	// 7. Valid bettermost_apply_secret_ref succeeds and stores encrypted secret in owner's env.
	applyResp := mcpSrv.HandleApplySecretRefToolCall(
		rctx,
		verifiedAlice,
		json.RawMessage(`6`),
		json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":"STRIPE_API_KEY"}`, secretRef)),
	)
	require.Nil(t, applyResp.Error)
	applyRes, ok := applyResp.Result.(mcpToolCallResult)
	require.True(t, ok)
	require.False(t, applyRes.IsError)
	require.Len(t, applyRes.Content, 1)

	respText := applyRes.Content[0].Text
	assert.NotContains(t, respText, rawSecret, "apply response must NEVER leak plaintext secret")
	assert.NotContains(t, respText, secretRef, "apply response must NEVER echo consumed secret_ref")

	var applyPayload map[string]any
	require.NoError(t, json.Unmarshal([]byte(respText), &applyPayload))
	assert.Equal(t, "applied", applyPayload["status"])
	assert.Equal(t, "STRIPE_API_KEY", applyPayload["secret_name"])

	applier.mu.Lock()
	assert.Equal(t, 1, applier.calls)
	assert.Equal(t, rawSecret, applier.applied["user_alice"]["STRIPE_API_KEY"])
	applier.mu.Unlock()

	// 8. Second call with the same secret_ref MUST fail cleanly and NOT call applier again!
	secondResp := mcpSrv.HandleApplySecretRefToolCall(
		rctx,
		verifiedAlice,
		json.RawMessage(`7`),
		json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":"STRIPE_API_KEY"}`, secretRef)),
	)
	require.Nil(t, secondResp.Error)
	secondRes := secondResp.Result.(mcpToolCallResult)
	assert.True(t, secondRes.IsError)
	assert.NotContains(t, secondRes.Content[0].Text, rawSecret)
	assert.Equal(t, 1, applier.calls)

	// 9. Verify applier failure returns clean error without leaking plaintext.
	req2, waitCh2, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    "thread_apply_1",
		RunID:       "run_apply_1",
		OwnerUserID: "user_alice",
		Title:       "Second Key",
		SecretName:  "SECOND_KEY",
	})
	require.NoError(t, err)
	const secret2 = "super_sensitive_failing_apply_value"
	_, err = mgr.SubmitSecret(rctx, req2.ID, "user_alice", secret2)
	require.NoError(t, err)
	out2 := <-waitCh2

	applier.mu.Lock()
	applier.err = errors.New("provisioner unavailable")
	applier.mu.Unlock()

	failResp := mcpSrv.HandleApplySecretRefToolCall(
		rctx,
		verifiedAlice,
		json.RawMessage(`8`),
		json.RawMessage(fmt.Sprintf(`{"secret_ref":%q,"secret_name":"SECOND_KEY"}`, out2.SecretRef)),
	)
	require.Nil(t, failResp.Error)
	failRes := failResp.Result.(mcpToolCallResult)
	assert.True(t, failRes.IsError)
	assert.NotContains(t, failRes.Content[0].Text, secret2)
}

func TestSecretRequest_MCPToolHelper_NoPlaintextLeakage(t *testing.T) {
	mgr := NewSecretRequestManager()
	logger := mlog.CreateConsoleTestLogger(t)

	verified := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_mcp_1",
			ThreadID:    "thread_mcp_1",
			OwnerUserID: "user_alice",
			ChannelID:   "chan_1",
			Scopes:      DefaultScopedRunTokenScopes,
		},
	}

	const rawSecret = "ghp_verySensitiveGitHubToken_XYZ123456"

	// Scope check: read-only token must be rejected.
	readOnly := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_mcp_ro",
			ThreadID:    "thread_mcp_1",
			OwnerUserID: "user_alice",
			Scopes:      []string{ScopeMCPRead},
		},
	}
	roRes, roRPCErr := HandleRequestSecretMCPCall(context.Background(), mgr, readOnly, json.RawMessage(`{"secret_name":"GH_TOKEN","title":"GitHub Token"}`), logger)
	assert.Nil(t, roRPCErr)
	assert.True(t, roRes.IsError)

	// Tool definition sanity check.
	def := RequestSecretMCPToolDefinition()
	assert.Equal(t, RequestSecretMCPToolName, def.Name)

	// Start blocking MCP tool call in background goroutine.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	type callOutput struct {
		res    mcpToolCallResult
		rpcErr *jsonrpcError
	}
	done := make(chan callOutput, 1)
	go func() {
		res, rpcErr := HandleRequestSecretMCPCall(
			ctx,
			mgr,
			verified,
			json.RawMessage(`{"secret_name":"GITHUB_TOKEN","title":"GitHub Personal Access Token","description":"Used to create a pull request.","placeholder":"ghp_..."}`),
			logger,
		)
		done <- callOutput{res: res, rpcErr: rpcErr}
	}()

	// Poll briefly until pending request appears for Alice.
	var pending []*SecretRequest
	require.Eventually(t, func() bool {
		var listErr error
		pending, listErr = mgr.ListPendingForUser(nil, "thread_mcp_1", "user_alice")
		return listErr == nil && len(pending) == 1
	}, 2*time.Second, 10*time.Millisecond)

	assert.Equal(t, "GitHub Personal Access Token", pending[0].Title)
	assert.Equal(t, "GITHUB_TOKEN", pending[0].SecretName)

	// Submit secret as Alice.
	_, err := mgr.SubmitSecret(nil, pending[0].ID, "user_alice", rawSecret)
	require.NoError(t, err)

	// Tool unblocks and returns ONLY {status, secret_ref, secret_name}.
	out := <-done
	require.Nil(t, out.rpcErr)
	require.False(t, out.res.IsError)
	require.Len(t, out.res.Content, 1)

	text := out.res.Content[0].Text
	assert.NotContains(t, text, rawSecret, "MCP tool response must NEVER contain plaintext secret")

	var payload map[string]any
	require.NoError(t, json.Unmarshal([]byte(text), &payload))
	assert.Equal(t, "submitted", payload["status"])
	assert.Equal(t, "GITHUB_TOKEN", payload["secret_name"])
	ref, ok := payload["secret_ref"].(string)
	require.True(t, ok)
	assert.True(t, strings.HasPrefix(ref, SecretRefPrefix))

	// Trusted server tool can consume secret_ref exactly once.
	consumed, err := mgr.ConsumeSecretRef(nil, ref, "thread_mcp_1", "user_alice")
	require.NoError(t, err)
	assert.Equal(t, rawSecret, consumed)
}

func TestSecretRequest_RecoverableSyncFailureAndFullRefTTLOnStoreSubmit(t *testing.T) {
	st := newMemHarnessStore()
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	mgr := NewSecretRequestManager(
		WithSecretRequestStore(st),
		WithSecretRequestClusterSecret("cluster-secret-key-round2"),
		WithSecretRequestClock(func() time.Time { return now }),
		WithSecretRequestDefaultTTL(10*time.Minute),
		WithSecretRefTTL(15*time.Minute),
	)

	// 1. Create request with 10m prompt deadline; submit 1 second before prompt deadline.
	req, _, err := mgr.CreateRequest(context.Background(), CreateSecretRequestParams{
		ThreadID:    "thread_ttl_1",
		RunID:       "run_ttl_1",
		OwnerUserID: "user_alice",
		Title:       "API Key",
		SecretName:  "MY_API_KEY",
		TTL:         10 * time.Minute,
	})
	require.NoError(t, err)

	now = now.Add(9*time.Minute + 59*time.Second)
	outcome, err := mgr.SubmitSecret(nil, req.ID, "user_alice", "sk_live_round2_secret")
	require.NoError(t, err)

	// 2. Advance past the original 10m prompt deadline (+30s): ref MUST still be valid for its 15m ref TTL.
	now = now.Add(30 * time.Second)

	// 3. Transient sync failure must preserve secret_ref for retry; subsequent success burns it permanently.
	attempts := 0
	var appliedValue string
	err = mgr.ConsumeAndApplySecretRef(nil, outcome.SecretRef, "thread_ttl_1", "user_alice", func(plaintext string) error {
		attempts++
		return errors.New("transient k8s timeout")
	})
	require.Error(t, err)
	assert.Equal(t, 1, attempts)

	err = mgr.ConsumeAndApplySecretRef(nil, outcome.SecretRef, "thread_ttl_1", "user_alice", func(plaintext string) error {
		attempts++
		appliedValue = plaintext
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, 2, attempts)
	assert.Equal(t, "sk_live_round2_secret", appliedValue)

	// 4. After successful apply, a second attempt MUST fail.
	err = mgr.ConsumeAndApplySecretRef(nil, outcome.SecretRef, "thread_ttl_1", "user_alice", func(plaintext string) error {
		return nil
	})
	require.ErrorIs(t, err, ErrSecretRefUnavailable)
}

type failingRestoreSecretStore struct {
	*memHarnessStore
	failNextSave bool
}

func (s *failingRestoreSecretStore) SaveSecretRequest(rctx request.CTX, req *model.AgentSecretRequest) (*model.AgentSecretRequest, error) {
	if s.failNextSave {
		s.failNextSave = false
		return nil, errors.New("db write unavailable during restore")
	}
	return s.memHarnessStore.SaveSecretRequest(rctx, req)
}

func TestSecretRequest_RestoreFailureReportsNonRetryable(t *testing.T) {
	baseStore := newMemHarnessStore()
	fStore := &failingRestoreSecretStore{memHarnessStore: baseStore}
	mgr := NewSecretRequestManager(
		WithSecretRequestStore(fStore),
		WithSecretRequestClusterSecret("cluster-secret-key-restore-fail"),
	)

	req, _, err := mgr.CreateRequest(context.Background(), CreateSecretRequestParams{
		ThreadID:    "thread_restore_fail",
		RunID:       "run_restore_fail",
		OwnerUserID: "user_alice",
		Title:       "API Key",
		SecretName:  "STRIPE_KEY",
	})
	require.NoError(t, err)

	outcome, err := mgr.SubmitSecret(nil, req.ID, "user_alice", "sk_live_cannot_restore")
	require.NoError(t, err)

	// Force SaveSecretRequest to fail during restore after SyncEnvironmentSecrets fails.
	fStore.failNextSave = true
	applier := newFakeSecretApplier()
	applier.err = errors.New("upstream sync error")

	verified := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			RunID:       "run_restore_fail",
			ThreadID:    "thread_restore_fail",
			OwnerUserID: "user_alice",
			Scopes:      []string{ScopeMCPWrite},
		},
	}
	rawArgs, _ := json.Marshal(map[string]any{
		"secret_ref":  outcome.SecretRef,
		"secret_name": "STRIPE_KEY",
	})

	res, rpcErr := HandleApplySecretRefMCPCall(nil, mgr, applier, verified, rawArgs, nil)
	require.Nil(t, rpcErr)
	require.True(t, res.IsError)
	require.NotEmpty(t, res.Content)
	assert.Contains(t, res.Content[0].Text, "could not preserve secret_ref")
	assert.Contains(t, res.Content[0].Text, "request the secret from the user again")
	assert.NotContains(t, res.Content[0].Text, "you may retry with the same secret_ref")
	assert.NotContains(t, res.Content[0].Text, "sk_live_cannot_restore")
}

func TestSecretRequest_InMemoryRestoreExpiryReportsNonRetryable(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	mgr := NewSecretRequestManager(
		WithSecretRequestClock(func() time.Time { return now }),
		WithSecretRefTTL(5*time.Minute),
	)

	req, _, err := mgr.CreateRequest(context.Background(), CreateSecretRequestParams{
		ThreadID:    "thread_mem_exp",
		RunID:       "run_mem_exp",
		OwnerUserID: "user_alice",
		Title:       "API Key",
		SecretName:  "MEM_KEY",
	})
	require.NoError(t, err)

	outcome, err := mgr.SubmitSecret(nil, req.ID, "user_alice", "sk_live_mem_secret")
	require.NoError(t, err)

	// Advance clock past ref TTL while applyFn is executing and returns an error -> restore must fail closed.
	err = mgr.ConsumeAndApplySecretRef(nil, outcome.SecretRef, "thread_mem_exp", "user_alice", func(plaintext string) error {
		now = now.Add(6 * time.Minute)
		return errors.New("sync failed while expiring")
	})
	require.ErrorIs(t, err, ErrSecretRefRestoreFailed)
}
