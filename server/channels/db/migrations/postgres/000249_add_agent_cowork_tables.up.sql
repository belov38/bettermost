CREATE TABLE IF NOT EXISTS agenthtmlartifacts (
    id VARCHAR(64) PRIMARY KEY,
    threadid VARCHAR(26) NOT NULL DEFAULT '',
    runid VARCHAR(26) NOT NULL DEFAULT '',
    owneruserid VARCHAR(26) NOT NULL,
    channelid VARCHAR(26) NOT NULL DEFAULT '',
    title VARCHAR(256) NOT NULL DEFAULT '',
    html TEXT NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    createat BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agenthtmlartifacts_owner_createat
    ON agenthtmlartifacts (owneruserid, createat DESC);

CREATE TABLE IF NOT EXISTS agentsecretrequests (
    id VARCHAR(64) PRIMARY KEY,
    threadid VARCHAR(26) NOT NULL,
    runid VARCHAR(26) NOT NULL DEFAULT '',
    owneruserid VARCHAR(26) NOT NULL,
    title VARCHAR(256) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    fieldlabel VARCHAR(128) NOT NULL DEFAULT '',
    placeholder VARCHAR(128) NOT NULL DEFAULT '',
    secretname VARCHAR(128) NOT NULL,
    state VARCHAR(32) NOT NULL,
    secretref VARCHAR(128) NOT NULL DEFAULT '',
    ciphertext BYTEA,
    expiresat BIGINT NOT NULL,
    createat BIGINT NOT NULL,
    resolvedat BIGINT NOT NULL DEFAULT 0,
    consumedat BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_agentsecretrequests_thread_owner_state
    ON agentsecretrequests (threadid, owneruserid, state)
    WHERE state = 'pending';

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentsecretrequests_secretref
    ON agentsecretrequests (secretref)
    WHERE secretref <> '';

ALTER TABLE agentschedules
    ADD COLUMN IF NOT EXISTS lastrunclaimtoken VARCHAR(64) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS lastrunclaimat BIGINT NOT NULL DEFAULT 0;
