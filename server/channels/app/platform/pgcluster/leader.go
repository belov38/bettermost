// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"time"

	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

const (
	leaderLockKeyPrefix  = "bettermost-pgcluster-leader-v1:"
	leaderConnectTimeout = 5 * time.Second
	leaderQueryTimeout   = 2 * time.Second
	leaderUnlockTimeout  = 2 * time.Second
	leaderMaxBackoff     = 10 * time.Second
)

// leaderLockKey returns the deterministic 64-bit PostgreSQL advisory lock key
// derived from the first 8 big-endian bytes of SHA-256("bettermost-pgcluster-leader-v1:" + clusterName).
func leaderLockKey(clusterName string) int64 {
	sum := sha256.Sum256([]byte(leaderLockKeyPrefix + clusterName))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

func (c *Cluster) IsLeader() bool {
	return c.isLeader.Load()
}

func (c *Cluster) setLeader(next bool) {
	if c.isLeader.Swap(next) != next {
		if c.host != nil {
			c.host.InvokeClusterLeaderChangedListeners()
		}
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func closeAndDiscardConn(conn *sql.Conn) {
	if conn == nil {
		return
	}
	// Mark the underlying driver connection bad so database/sql physically closes
	// the PostgreSQL TCP session rather than returning it to the idle pool on
	// non-TCP errors (e.g. context.DeadlineExceeded / statement cancel).
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	_ = conn.Close()
}

func (c *Cluster) leaderLoop(ctx context.Context, clusterName, dsn string) {
	defer c.wg.Done()

	db, err := sql.Open("postgres", dsn)
	if err != nil {
		c.logError("Failed to initialize PostgreSQL database handle for cluster leader advisory lock",
			mlog.String("error", redactDSN(err.Error(), dsn)),
		)
		return
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	lockKey := leaderLockKey(clusterName)
	var conn *sql.Conn

	defer func() {
		wasLeader := c.isLeader.Load()
		c.setLeader(false)
		if conn != nil {
			if wasLeader {
				unlockCtx, unlockCancel := context.WithTimeout(context.Background(), leaderUnlockTimeout)
				if _, unlockErr := conn.ExecContext(unlockCtx, "SELECT pg_advisory_unlock($1)", lockKey); unlockErr != nil {
					c.logWarn("Failed to explicitly unlock PostgreSQL cluster leader advisory lock on shutdown",
						mlog.String("error", redactDSN(unlockErr.Error(), dsn)),
					)
				}
				unlockCancel()
			}
			_ = conn.Close()
		}
		_ = db.Close()
	}()

	minBackoff := min(max(2*c.leaderPollInterval, 250*time.Millisecond), time.Second)
	maxBackoff := max(minBackoff, min(c.maxReconnectInterval, leaderMaxBackoff))
	backoff := minBackoff

	queryTimeout := c.leaderQueryTimeout
	if queryTimeout <= 0 {
		queryTimeout = leaderQueryTimeout
	}

	dropConn := func(reason string, connErr error) {
		if conn != nil {
			closeAndDiscardConn(conn)
			conn = nil
		}
		wasLeader := c.isLeader.Load()
		c.setLeader(false)
		if ctx.Err() == nil && connErr != nil {
			c.logWarn("PostgreSQL cluster leader session lost",
				mlog.String("reason", reason),
				mlog.Bool("was_leader", wasLeader),
				mlog.String("error", redactDSN(connErr.Error(), dsn)),
			)
		}
	}

	for {
		if ctx.Err() != nil {
			return
		}

		if conn == nil {
			dialCtx, dialCancel := context.WithTimeout(ctx, leaderConnectTimeout)
			type connResult struct {
				conn *sql.Conn
				err  error
			}
			connCh := make(chan connResult, 1)
			go func() {
				cn, cnErr := db.Conn(dialCtx)
				connCh <- connResult{conn: cn, err: cnErr}
			}()
			select {
			case res := <-connCh:
				dialCancel()
				conn, err = res.conn, res.err
			case <-dialCtx.Done():
				dialCancel()
				err = dialCtx.Err()
				// lib/pq's startup handshake can ignore ctx cancellation on a blackholed socket;
				// clean up the connection asynchronously if it eventually returns.
				go func() {
					if res := <-connCh; res.conn != nil {
						closeAndDiscardConn(res.conn)
					}
				}()
			}
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				c.logWarn("Failed to connect PostgreSQL cluster leader advisory-lock session",
					mlog.String("error", redactDSN(err.Error(), dsn)),
				)
				if !sleepCtx(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
			backoff = minBackoff
		}

		if !c.isLeader.Load() {
			qCtx, qCancel := context.WithTimeout(ctx, queryTimeout)
			var acquired bool
			err = conn.QueryRowContext(qCtx, "SELECT pg_try_advisory_lock($1)", lockKey).Scan(&acquired)
			qCancel()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				dropConn("advisory_lock_poll", err)
				if !sleepCtx(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
			if acquired {
				if ctx.Err() != nil {
					unlockCtx, unlockCancel := context.WithTimeout(context.Background(), leaderUnlockTimeout)
					_, _ = conn.ExecContext(unlockCtx, "SELECT pg_advisory_unlock($1)", lockKey)
					unlockCancel()
					return
				}
				c.setLeader(true)
				c.logInfo("Acquired PostgreSQL cluster leader advisory lock",
					mlog.String("cluster_name", clusterName),
					mlog.String("node_id", c.GetClusterId()),
				)
			}
		} else {
			// While leader, check liveness on the SAME pinned *sql.Conn using SELECT 1.
			// Never re-call pg_try_advisory_lock because PostgreSQL session advisory locks are re-entrant.
			keepaliveSQL := "SELECT 1"
			if c.leaderKeepaliveQueryFn != nil {
				keepaliveSQL = c.leaderKeepaliveQueryFn()
			}
			qCtx, qCancel := context.WithTimeout(ctx, queryTimeout)
			var one int
			err = conn.QueryRowContext(qCtx, keepaliveSQL).Scan(&one)
			qCancel()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				dropConn("leader_keepalive", err)
				if !sleepCtx(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
		}

		if !sleepCtx(ctx, c.leaderPollInterval) {
			return
		}
	}
}
