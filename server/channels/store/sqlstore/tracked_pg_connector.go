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

type trackedNetConnSlot struct {
	mu sync.Mutex
	nc net.Conn
}

func (s *trackedNetConnSlot) set(nc net.Conn) {
	s.mu.Lock()
	s.nc = nc
	s.mu.Unlock()
}

func (s *trackedNetConnSlot) get() net.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.nc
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
	// Apply the caller's acquisition deadline to the newly dialed net.Conn BEFORE pq runs
	// TLS handshake, PostgreSQL startup/auth, and target_session_attrs checks so a stalled
	// cold connection startup can never exceed BeginBounded's lockCtx budget (Major #4).
	if dl, ok := ctx.Deadline(); ok {
		_ = nc.SetDeadline(dl)
	}
	if slot, ok := ctx.Value(trackedNetConnSlotKey{}).(*trackedNetConnSlot); ok && slot != nil {
		slot.set(nc)
		if ctx.Err() != nil {
			_ = nc.Close()
			return nil, ctx.Err()
		}
	}
	return nc, nil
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
	slot := &trackedNetConnSlot{}
	// Interrupt an in-flight TLS/PostgreSQL startup handshake promptly even if ctx is
	// cancelled early (or carries no wall-clock deadline).
	stopCancel := context.AfterFunc(ctx, func() {
		if nc := slot.get(); nc != nil {
			_ = nc.SetDeadline(time.Now().Add(-time.Second))
		}
	})
	dc, err := c.inner.Connect(context.WithValue(ctx, trackedNetConnSlotKey{}, slot))
	stopCancel()
	nc := slot.get()
	if err != nil {
		if nc != nil {
			_ = nc.Close()
		}
		return nil, err
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		_ = dc.Close()
		if nc != nil {
			_ = nc.Close()
		}
		return nil, ctxErr
	}
	// Clear the startup deadline before returning the healthy connection to the pool so
	// subsequent normal queries on this pooled connection are unaffected.
	if nc != nil {
		_ = nc.SetDeadline(time.Time{})
	}
	return &trackedDriverConn{
		inner:   dc,
		netConn: nc,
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
