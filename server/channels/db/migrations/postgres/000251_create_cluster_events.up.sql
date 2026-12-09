CREATE UNLOGGED TABLE IF NOT EXISTS clusterevents (
    id VARCHAR(36) PRIMARY KEY,
    clustername VARCHAR(64) NOT NULL,
    sourceid VARCHAR(128) NOT NULL,
    payload BYTEA NOT NULL,
    createat BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_clusterevents_createat
    ON clusterevents (createat);
