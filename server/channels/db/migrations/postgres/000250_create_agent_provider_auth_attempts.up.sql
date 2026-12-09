CREATE TABLE IF NOT EXISTS agentproviderauthattempts (
    id VARCHAR(64) PRIMARY KEY,
    owneruserid VARCHAR(26) NOT NULL,
    sessionid VARCHAR(26) NOT NULL,
    environmentid VARCHAR(26) NOT NULL,
    providerinstanceid VARCHAR(26) NOT NULL,
    driverkind VARCHAR(64) NOT NULL,
    instancekey VARCHAR(128) NOT NULL,
    method VARCHAR(64) NOT NULL,
    connectednodeid VARCHAR(128) NOT NULL DEFAULT '',
    conngen BIGINT NOT NULL DEFAULT 0,
    state VARCHAR(32) NOT NULL,
    challengeciphertext BYTEA,
    expiresat BIGINT NOT NULL,
    verificationstatus VARCHAR(64) NOT NULL DEFAULT '',
    errorcode VARCHAR(64) NOT NULL DEFAULT '',
    errormessage TEXT NOT NULL DEFAULT '',
    createat BIGINT NOT NULL,
    updateat BIGINT NOT NULL,
    terminalat BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_agentproviderauthattempts_env_state
    ON agentproviderauthattempts (environmentid, state);

CREATE INDEX IF NOT EXISTS idx_agentproviderauthattempts_session_lookup
    ON agentproviderauthattempts (owneruserid, sessionid, environmentid, providerinstanceid)
    WHERE state NOT IN ('succeeded', 'failed', 'canceled', 'expired');

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentproviderauthattempts_active_lock
    ON agentproviderauthattempts (environmentid, driverkind, instancekey)
    WHERE state NOT IN ('succeeded', 'failed', 'canceled', 'expired');
