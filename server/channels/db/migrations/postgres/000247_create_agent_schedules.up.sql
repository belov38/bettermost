CREATE TABLE IF NOT EXISTS agentschedules (
    id VARCHAR(26) PRIMARY KEY,
    userid VARCHAR(26) NOT NULL,
    botuserid VARCHAR(26) NOT NULL,
    channelid VARCHAR(26) NOT NULL DEFAULT '',
    title VARCHAR(256) NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    cronexpr VARCHAR(128) NOT NULL DEFAULT '',
    intervalseconds INTEGER NOT NULL DEFAULT 0,
    nextrunat BIGINT NOT NULL DEFAULT 0,
    lastrunat BIGINT NOT NULL DEFAULT 0,
    lastrunid VARCHAR(26) NOT NULL DEFAULT '',
    lasterror TEXT NOT NULL DEFAULT '',
    driver VARCHAR(32) NOT NULL DEFAULT '',
    model VARCHAR(128) NOT NULL DEFAULT '',
    cwd VARCHAR(1024) NOT NULL DEFAULT '',
    runtimemode VARCHAR(32) NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    createat BIGINT NOT NULL,
    updateat BIGINT NOT NULL,
    deleteat BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_agentschedules_user_deleteat
    ON agentschedules (userid, createat DESC)
    WHERE deleteat = 0;

CREATE INDEX IF NOT EXISTS idx_agentschedules_due
    ON agentschedules (nextrunat ASC)
    WHERE enabled = TRUE AND deleteat = 0 AND nextrunat > 0;
