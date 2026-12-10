// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"net"
	"sync"
	"time"

	"github.com/lib/pq"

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
// derived from the first 8 big-endian bytes of SHA-256("bettermost-pgcluster-leader-v1:" + rawClusterName).
func leaderLockKey(clusterName string) int64 {
	full := rawClusterName(clusterName)
	sum := sha256.Sum256([]byte(leaderLockKeyPrefix + full))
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

type trackedNetConn struct {
	net.Conn
	dialer *trackingDialer
	once   sync.Once
}

func (tc *trackedNetConn) Close() error {
	tc.once.Do(func() {
		tc.dialer.untrack(tc)
	})
	return tc.Conn.Close()
}

type trackingDialer struct {
	mu     sync.Mutex
	conns  map[*trackedNetConn]struct{}
	closed bool
}

func newTrackingDialer() *trackingDialer {
	return &trackingDialer{
		conns: make(map[*trackedNetConn]struct{}),
	}
}

func (d *trackingDialer) untrack(tc *trackedNetConn) {
	d.mu.Lock()
	delete(d.conns, tc)
	d.mu.Unlock()
}

func (d *trackingDialer) track(conn net.Conn, err error) (net.Conn, error) {
	if err != nil {
		return nil, err
	}
	tc := &trackedNetConn{Conn: conn, dialer: d}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		_ = conn.Close()
		return nil, net.ErrClosed
	}
	d.conns[tc] = struct{}{}
	d.mu.Unlock()
	return tc, nil
}

func (d *trackingDialer) Dial(network, address string) (net.Conn, error) {
	return d.track(net.DialTimeout(network, address, leaderConnectTimeout))
}

func (d *trackingDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	if timeout <= 0 {
		timeout = leaderConnectTimeout
	}
	return d.track(net.DialTimeout(network, address, timeout))
}

// CloseAll physically closes every open socket opened via this dialer,
// immediately unblocking any lib/pq read stuck on a blackholed socket.
func (d *trackingDialer) CloseAll() {
	d.mu.Lock()
	d.closed = true
	conns := make([]*trackedNetConn, 0, len(d.conns))
	for tc := range d.conns {
		conns = append(conns, tc)
	}
	clear(d.conns)
	d.mu.Unlock()
	for _, tc := range conns {
		_ = tc.Conn.Close()
	}
}

func openLeaderDB(dsn string) (*sql.DB, *trackingDialer, error) {
	connector, err := pq.NewConnector(dsn)
	if err != nil {
		return nil, nil, err
	}
	dialer := newTrackingDialer()
	connector.Dialer(dialer)

	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	return db, dialer, nil
}

// queryRowBounded executes QueryRowContext(...).Scan(dest) in a child goroutine
// and selects on completion vs qCtx.Done()/ctx.Done(). Returns (err, timedOutOrStuck).
// When timedOutOrStuck is true, the query goroutine is still blocked inside the driver
// (e.g. a blackholed socket), so the caller must close the underlying socket/DB to unblock it.
func queryRowBounded(ctx, qCtx context.Context, conn *sql.Conn, query string, args []any, dest any) (bool, <-chan struct{}, error) {
	errCh := make(chan error, 1)
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		errCh <- conn.QueryRowContext(qCtx, query, args...).Scan(dest)
	}()
	select {
	case err := <-errCh:
		return false, nil, err
	case <-qCtx.Done():
		return true, doneCh, qCtx.Err()
	case <-ctx.Done():
		return true, doneCh, ctx.Err()
	}
}

func (c *Cluster) leaderLoop(ctx context.Context, fullClusterName, dsn string, leaderDone chan struct{}) {
	defer close(leaderDone)

	db, dialer, err := openLeaderDB(dsn)
	if err != nil {
		c.logError("Failed to initialize PostgreSQL database handle for cluster leader advisory lock",
			mlog.String("error", redactDSN(err.Error(), dsn)),
		)
		return
	}

	lockKey := leaderLockKey(fullClusterName)
	var conn *sql.Conn

	cleanupStuckSession := func(oldDB *sql.DB, oldDialer *trackingDialer, oldConn *sql.Conn, waitCh <-chan struct{}) {
		if oldDialer != nil {
			oldDialer.CloseAll()
		}
		go func() {
			if waitCh != nil {
				<-waitCh
			}
			closeAndDiscardConn(oldConn)
			if oldDB != nil {
				_ = oldDB.Close()
			}
		}()
	}

	unlockAndClose := func(unlockErrLog string) {
		if conn == nil {
			if dialer != nil {
				dialer.CloseAll()
			}
			if db != nil {
				_ = db.Close()
			}
			return
		}
		unlockCtx, unlockCancel := context.WithTimeout(context.Background(), leaderUnlockTimeout)
		unlockErrCh := make(chan error, 1)
		unlockDone := make(chan struct{})
		go func(cn *sql.Conn) {
			defer close(unlockDone)
			_, unlockErr := cn.ExecContext(unlockCtx, "SELECT pg_advisory_unlock($1)", lockKey)
			unlockErrCh <- unlockErr
		}(conn)
		select {
		case unlockErr := <-unlockErrCh:
			unlockCancel()
			if unlockErr != nil && unlockErrLog != "" {
				c.logWarn(unlockErrLog,
					mlog.String("error", redactDSN(unlockErr.Error(), dsn)),
				)
			}
			closeAndDiscardConn(conn)
			conn = nil
			if dialer != nil {
				dialer.CloseAll()
			}
			if db != nil {
				_ = db.Close()
			}
		case <-unlockCtx.Done():
			unlockCancel()
			c.logWarn("Timed out unlocking PostgreSQL cluster leader advisory lock on shutdown; closing socket")
			cleanupStuckSession(db, dialer, conn, unlockDone)
			conn = nil
			db = nil
			dialer = nil
		}
	}

	defer func() {
		wasLeader := c.isLeader.Load()
		c.setLeader(false)
		if conn != nil && wasLeader {
			unlockAndClose("Failed to explicitly unlock PostgreSQL cluster leader advisory lock on shutdown")
			return
		}
		if conn != nil {
			closeAndDiscardConn(conn)
		}
		if dialer != nil {
			dialer.CloseAll()
		}
		if db != nil {
			_ = db.Close()
		}
	}()

	minBackoff := min(max(2*c.leaderPollInterval, 250*time.Millisecond), time.Second)
	maxBackoff := max(minBackoff, min(c.maxReconnectInterval, leaderMaxBackoff))
	backoff := minBackoff

	queryTimeout := c.leaderQueryTimeout
	if queryTimeout <= 0 {
		queryTimeout = leaderQueryTimeout
	}

	dropConn := func(reason string, connErr error, stuck bool, waitCh <-chan struct{}) {
		wasLeader := c.isLeader.Load()
		c.setLeader(false)
		if stuck {
			oldDB, oldDialer, oldConn := db, dialer, conn
			db, dialer, conn = nil, nil, nil
			cleanupStuckSession(oldDB, oldDialer, oldConn, waitCh)
		} else if conn != nil {
			closeAndDiscardConn(conn)
			conn = nil
		}
		if ctx.Err() == nil && connErr != nil {
			c.logWarn("PostgreSQL cluster leader session lost",
				mlog.String("reason", reason),
				mlog.Bool("was_leader", wasLeader),
				mlog.Bool("socket_reset", stuck),
				mlog.String("error", redactDSN(connErr.Error(), dsn)),
			)
		}
	}

	for {
		if ctx.Err() != nil {
			return
		}

		if db == nil {
			newDB, newDialer, openErr := openLeaderDB(dsn)
			if openErr != nil {
				if ctx.Err() != nil {
					return
				}
				c.logWarn("Failed to reopen PostgreSQL database handle for cluster leader advisory lock",
					mlog.String("error", redactDSN(openErr.Error(), dsn)),
				)
				if !sleepCtx(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
			db, dialer = newDB, newDialer
		}

		if conn == nil {
			dialCtx, dialCancel := context.WithTimeout(ctx, leaderConnectTimeout)
			type connResult struct {
				conn *sql.Conn
				err  error
			}
			connCh := make(chan connResult, 1)
			go func(d *sql.DB) {
				cn, cnErr := d.Conn(dialCtx)
				connCh <- connResult{conn: cn, err: cnErr}
			}(db)
			var dialStuck bool
			select {
			case res := <-connCh:
				dialCancel()
				conn, err = res.conn, res.err
			case <-dialCtx.Done():
				dialCancel()
				err = dialCtx.Err()
				dialStuck = true
			}
			if dialStuck {
				oldDB, oldDialer := db, dialer
				db, dialer = nil, nil
				if oldDialer != nil {
					oldDialer.CloseAll()
				}
				go func() {
					if res := <-connCh; res.conn != nil {
						closeAndDiscardConn(res.conn)
					}
					if oldDB != nil {
						_ = oldDB.Close()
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
			stuck, waitCh, err := queryRowBounded(ctx, qCtx, conn, "SELECT pg_try_advisory_lock($1)", []any{lockKey}, &acquired)
			qCancel()
			if err != nil {
				if stuck {
					dropConn("advisory_lock_poll", err, true, waitCh)
					if ctx.Err() != nil {
						return
					}
				} else {
					if ctx.Err() != nil {
						return
					}
					dropConn("advisory_lock_poll", err, false, nil)
				}
				if !sleepCtx(ctx, backoff) {
					return
				}
				backoff = min(backoff*2, maxBackoff)
				continue
			}
			if acquired {
				if ctx.Err() != nil {
					unlockAndClose("Failed to unlock canceled PostgreSQL cluster leader acquisition")
					return
				}
				c.setLeader(true)
				c.logInfo("Acquired PostgreSQL cluster leader advisory lock",
					mlog.String("cluster_name", fullClusterName),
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
			stuck, waitCh, err := queryRowBounded(ctx, qCtx, conn, keepaliveSQL, nil, &one)
			qCancel()
			if err != nil {
				if stuck {
					dropConn("leader_keepalive", err, true, waitCh)
					if ctx.Err() != nil {
						return
					}
				} else {
					if ctx.Err() != nil {
						return
					}
					dropConn("leader_keepalive", err, false, nil)
				}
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
