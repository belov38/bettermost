// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lib/pq"
	"github.com/pkg/errors"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	sqlUtils "github.com/mattermost/mattermost/server/public/utils/sql"
)

type trackedNetConnSlotKey struct{}

type acquiringNetConn struct {
	net.Conn
	mu              sync.Mutex
	acquiring       bool
	hasDeadline     bool
	acquireDeadline time.Time
}

func newAcquiringNetConn(nc net.Conn, deadline time.Time, hasDeadline bool) *acquiringNetConn {
	ac := &acquiringNetConn{
		Conn:            nc,
		acquiring:       true,
		hasDeadline:     hasDeadline,
		acquireDeadline: deadline,
	}
	if hasDeadline {
		_ = nc.SetDeadline(deadline)
	}
	return ac
}

func (c *acquiringNetConn) clampDeadlineLocked(t time.Time) time.Time {
	if c.acquiring && c.hasDeadline {
		if t.IsZero() || t.After(c.acquireDeadline) {
			return c.acquireDeadline
		}
	}
	return t
}

func (c *acquiringNetConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	eff := c.clampDeadlineLocked(t)
	c.mu.Unlock()
	return c.Conn.SetDeadline(eff)
}

func (c *acquiringNetConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	eff := c.clampDeadlineLocked(t)
	c.mu.Unlock()
	return c.Conn.SetReadDeadline(eff)
}

func (c *acquiringNetConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	eff := c.clampDeadlineLocked(t)
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(eff)
}

func (c *acquiringNetConn) finishAcquire() {
	c.mu.Lock()
	c.acquiring = false
	c.mu.Unlock()
	_ = c.Conn.SetDeadline(time.Time{})
}

type trackedNetConnSlot struct {
	mu               sync.Mutex
	ac               *acquiringNetConn
	aborted          bool
	outerDeadline    time.Time
	hasOuterDeadline bool
}

func (s *trackedNetConnSlot) set(ac *acquiringNetConn) bool {
	s.mu.Lock()
	if s.aborted {
		s.mu.Unlock()
		if ac != nil {
			_ = ac.Conn.Close()
		}
		return false
	}
	s.ac = ac
	s.mu.Unlock()
	return true
}

func (s *trackedNetConnSlot) get() *acquiringNetConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ac
}

func (s *trackedNetConnSlot) abort() {
	s.mu.Lock()
	s.aborted = true
	ac := s.ac
	s.mu.Unlock()
	if ac != nil {
		_ = ac.Conn.SetDeadline(time.Now().Add(-time.Second))
		_ = ac.Conn.Close()
	}
}

// trackedPQDialer records the underlying TCP net.Conn created by pq.Connector.Connect so
// bounded fenced transactions can apply real transport deadlines to BEGIN / COMMIT / ROLLBACK
// and discard poisoned connections when a response is withheld on the wire.
type trackedPQDialer struct {
	d net.Dialer
}

func (d *trackedPQDialer) Dial(network, address string) (net.Conn, error) {
	return d.d.Dial(network, address)
}

func (d *trackedPQDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return d.DialContext(ctx, network, address)
}

func (d *trackedPQDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	nc, err := d.d.DialContext(ctx, network, address)
	if err != nil {
		return nil, err
	}
	// Wrap the newly dialed net.Conn in an acquisition deadline guard clamped to the outer
	// Connect(ctx) deadline (NOT pq's shorter connect_timeout child deadline). During startup,
	// pq's shorter connect_timeout is still honored via min(t, outerDeadline); when pq calls
	// SetDeadline(time.Time{}) before checkTSA, acquiringNetConn restores outerDeadline instead
	// of clearing to infinity or prematurely truncating to connect_timeout (Major #4 / CR #4875560059).
	slot, _ := ctx.Value(trackedNetConnSlotKey{}).(*trackedNetConnSlot)
	var dl time.Time
	var hasDL bool
	if slot != nil {
		dl, hasDL = slot.outerDeadline, slot.hasOuterDeadline
	} else {
		dl, hasDL = ctx.Deadline()
	}
	ac := newAcquiringNetConn(nc, dl, hasDL)
	if slot != nil {
		if !slot.set(ac) {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return nil, ctxErr
			}
			return nil, context.Canceled
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			slot.abort()
			return nil, ctxErr
		}
	}
	return ac, nil
}

type trackedPQConnector struct {
	inner *pq.Connector
}

func newTrackedPQConnector(dsn string) (*trackedPQConnector, error) {
	c, err := pq.NewConnector(dsn)
	if err != nil {
		return nil, err
	}
	c.Dialer(&trackedPQDialer{})
	return &trackedPQConnector{inner: c}, nil
}

func (c *trackedPQConnector) Connect(ctx context.Context) (driver.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	outerDL, hasOuterDL := ctx.Deadline()
	slot := &trackedNetConnSlot{
		outerDeadline:    outerDL,
		hasOuterDeadline: hasOuterDL,
	}
	// Interrupt an in-flight TLS/PostgreSQL startup/checkTSA handshake immediately on ctx.Done()
	// by closing the underlying socket (even if pq cleared its own deadline before checkTSA).
	stopCancel := context.AfterFunc(ctx, func() {
		slot.abort()
	})
	dc, err := c.inner.Connect(context.WithValue(ctx, trackedNetConnSlotKey{}, slot))
	stopCancel()
	ac := slot.get()
	var rawNC net.Conn
	if ac != nil {
		rawNC = ac.Conn
	}
	if err != nil {
		if rawNC != nil {
			_ = rawNC.Close()
		}
		return nil, err
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		_ = dc.Close()
		if rawNC != nil {
			_ = rawNC.Close()
		}
		return nil, ctxErr
	}
	// Release the acquisition clamp and clear the startup deadline before returning the healthy
	// connection to the pool so subsequent normal queries on this pooled connection are unaffected.
	if ac != nil {
		ac.finishAcquire()
	}
	return &trackedDriverConn{
		inner:   dc,
		netConn: rawNC,
	}, nil
}

func (c *trackedPQConnector) Driver() driver.Driver {
	return c.inner.Driver()
}

// trackedDriverConn wraps a pq driver.Conn while forwarding every optional database/sql/driver
// interface that pq implements, plus exposing bounded net.Conn deadline control and poison marking.
type trackedDriverConn struct {
	inner    driver.Conn
	netConn  net.Conn
	poisoned atomic.Bool
}

var (
	_ driver.Conn               = (*trackedDriverConn)(nil)
	_ driver.ConnBeginTx        = (*trackedDriverConn)(nil)
	_ driver.ConnPrepareContext = (*trackedDriverConn)(nil)
	_ driver.ExecerContext      = (*trackedDriverConn)(nil)
	_ driver.QueryerContext     = (*trackedDriverConn)(nil)
	_ driver.Pinger             = (*trackedDriverConn)(nil)
	_ driver.SessionResetter    = (*trackedDriverConn)(nil)
	_ driver.Validator          = (*trackedDriverConn)(nil)
	_ driver.NamedValueChecker  = (*trackedDriverConn)(nil)
)

func (c *trackedDriverConn) setNetDeadline(deadline time.Time) {
	if c != nil && c.netConn != nil {
		_ = c.netConn.SetDeadline(deadline)
	}
}

func (c *trackedDriverConn) clearNetDeadline() {
	if c != nil && c.netConn != nil {
		_ = c.netConn.SetDeadline(time.Time{})
	}
}

func (c *trackedDriverConn) poisonAndClose() {
	if c == nil {
		return
	}
	c.poisoned.Store(true)
	if c.netConn != nil {
		_ = c.netConn.Close()
	}
}

func (c *trackedDriverConn) Prepare(query string) (driver.Stmt, error) {
	return c.inner.Prepare(query)
}

func (c *trackedDriverConn) Close() error {
	c.poisoned.Store(true)
	return c.inner.Close()
}

func (c *trackedDriverConn) Begin() (driver.Tx, error) {
	return c.inner.Begin()
}

func (c *trackedDriverConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if b, ok := c.inner.(driver.ConnBeginTx); ok {
		return b.BeginTx(ctx, opts)
	}
	return c.inner.Begin()
}

func (c *trackedDriverConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	if p, ok := c.inner.(driver.ConnPrepareContext); ok {
		return p.PrepareContext(ctx, query)
	}
	return c.inner.Prepare(query)
}

func (c *trackedDriverConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if e, ok := c.inner.(driver.ExecerContext); ok {
		return e.ExecContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

func (c *trackedDriverConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if q, ok := c.inner.(driver.QueryerContext); ok {
		return q.QueryContext(ctx, query, args)
	}
	return nil, driver.ErrSkip
}

func (c *trackedDriverConn) Ping(ctx context.Context) error {
	if c.poisoned.Load() {
		return driver.ErrBadConn
	}
	if p, ok := c.inner.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *trackedDriverConn) ResetSession(ctx context.Context) error {
	if c.poisoned.Load() {
		return driver.ErrBadConn
	}
	if r, ok := c.inner.(driver.SessionResetter); ok {
		return r.ResetSession(ctx)
	}
	return nil
}

func (c *trackedDriverConn) IsValid() bool {
	if c.poisoned.Load() {
		return false
	}
	if v, ok := c.inner.(driver.Validator); ok {
		return v.IsValid()
	}
	return true
}

func (c *trackedDriverConn) CheckNamedValue(nv *driver.NamedValue) error {
	if ch, ok := c.inner.(driver.NamedValueChecker); ok {
		return ch.CheckNamedValue(nv)
	}
	return driver.ErrSkip
}

// openTrackedPostgresMasterDB opens the master PostgreSQL pool using trackedPQConnector while
// matching sqlUtils.SetupConnection's ping retries and pool configuration verbatim.
func openTrackedPostgresMasterDB(logger mlog.LoggerIFace, dataSource string, settings *model.SqlSettings, attempts int) (*sql.DB, error) {
	connector, err := newTrackedPQConnector(dataSource)
	if err != nil {
		return nil, errors.Wrap(err, "failed to create tracked postgres connector")
	}
	db := sql.OpenDB(connector)

	sanitized, err := model.SanitizeDataSource(*settings.DriverName, dataSource)
	if err != nil {
		sanitized = model.FakeSetting
	}
	log := logger.With(
		mlog.String("database", "master"),
		mlog.String("dataSource", sanitized),
	)

	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			log.Info("Pinging SQL", mlog.Int("attempt", attempt))
		}
		ctx, cancel := context.WithTimeout(context.Background(), sqlUtils.DBPingTimeout)
		err = db.PingContext(ctx)
		cancel()
		if err != nil {
			if attempt == attempts {
				_ = db.Close()
				return nil, err
			}
			log.Error("Failed to ping DB", mlog.Float("retrying in seconds", sqlUtils.DBConnRetrySleep.Seconds()), mlog.Err(err))
			time.Sleep(sqlUtils.DBConnRetrySleep)
			continue
		}
		break
	}

	db.SetMaxIdleConns(*settings.MaxIdleConns)
	db.SetMaxOpenConns(*settings.MaxOpenConns)
	db.SetConnMaxLifetime(time.Duration(*settings.ConnMaxLifetimeMilliseconds) * time.Millisecond)
	db.SetConnMaxIdleTime(time.Duration(*settings.ConnMaxIdleTimeMilliseconds) * time.Millisecond)
	return db, nil
}
