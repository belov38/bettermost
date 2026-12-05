ALTER TABLE bots ADD COLUMN IF NOT EXISTS isagent boolean NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS agentenvironments (
    id VARCHAR(26) PRIMARY KEY,
    owneruserid VARCHAR(26) NOT NULL,
    name VARCHAR(128) NOT NULL DEFAULT '',
    provisionerkind VARCHAR(32) NOT NULL,
    status VARCHAR(32) NOT NULL,
    k8sstatefulsetname VARCHAR(253) NOT NULL DEFAULT '',
    k8ssecretname VARCHAR(253) NOT NULL DEFAULT '',
    k8spvcname VARCHAR(253) NOT NULL DEFAULT '',
    authtokenhash VARCHAR(128) NOT NULL DEFAULT '',
    workspaceroot VARCHAR(1024) NOT NULL DEFAULT '',
    idlesuspendminutes INTEGER NOT NULL DEFAULT 30,
    lastactivityat BIGINT NOT NULL DEFAULT 0,
    lastheartbeatat BIGINT NOT NULL DEFAULT 0,
    connectednodeid VARCHAR(128) NOT NULL DEFAULT '',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    createat BIGINT NOT NULL,
    updateat BIGINT NOT NULL,
    deleteat BIGINT NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentenvironments_owner_active
    ON agentenvironments (owneruserid)
    WHERE deleteat = 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentenvironments_authtokenhash
    ON agentenvironments (authtokenhash)
    WHERE authtokenhash <> '' AND deleteat = 0;

CREATE INDEX IF NOT EXISTS idx_agentenvironments_status_activity
    ON agentenvironments (status, lastactivityat)
    WHERE deleteat = 0;

CREATE TABLE IF NOT EXISTS agentproviderinstances (
    id VARCHAR(26) PRIMARY KEY,
    environmentid VARCHAR(26) NOT NULL,
    driverkind VARCHAR(32) NOT NULL,
    instancekey VARCHAR(128) NOT NULL,
    displayname VARCHAR(128) NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(32) NOT NULL DEFAULT '',
    version VARCHAR(64) NOT NULL DEFAULT '',
    authstatus VARCHAR(32) NOT NULL DEFAULT '',
    capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
    models JSONB NOT NULL DEFAULT '[]'::jsonb,
    updateat BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentproviderinstances_env_key
    ON agentproviderinstances (environmentid, driverkind, instancekey);

CREATE INDEX IF NOT EXISTS idx_agentproviderinstances_env
    ON agentproviderinstances (environmentid);

CREATE TABLE IF NOT EXISTS agentthreads (
    id VARCHAR(26) PRIMARY KEY,
    owneruserid VARCHAR(26) NOT NULL,
    environmentid VARCHAR(26) NOT NULL,
    channelid VARCHAR(26) NOT NULL,
    rootpostid VARCHAR(26) NOT NULL,
    botuserid VARCHAR(26) NOT NULL,
    title VARCHAR(256) NOT NULL DEFAULT '',
    titlesource VARCHAR(32) NOT NULL DEFAULT 'fallback',
    driverkind VARCHAR(32) NOT NULL,
    providerinstanceid VARCHAR(26) NOT NULL DEFAULT '',
    nativethreadid VARCHAR(256) NOT NULL DEFAULT '',
    model VARCHAR(128) NOT NULL DEFAULT '',
    runtimemode VARCHAR(32) NOT NULL DEFAULT '',
    interactionmode VARCHAR(32) NOT NULL DEFAULT '',
    cwd VARCHAR(1024) NOT NULL DEFAULT '',
    tokenusage JSONB NOT NULL DEFAULT '{}'::jsonb,
    archivedat BIGINT NOT NULL DEFAULT 0,
    createat BIGINT NOT NULL,
    updateat BIGINT NOT NULL,
    deleteat BIGINT NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentthreads_rootpostid
    ON agentthreads (rootpostid)
    WHERE deleteat = 0;

CREATE INDEX IF NOT EXISTS idx_agentthreads_owner_archived_updateat
    ON agentthreads (owneruserid, archivedat, updateat DESC)
    WHERE deleteat = 0;

CREATE INDEX IF NOT EXISTS idx_agentthreads_environmentid
    ON agentthreads (environmentid)
    WHERE deleteat = 0;

CREATE TABLE IF NOT EXISTS agentruns (
    id VARCHAR(26) PRIMARY KEY,
    agentthreadid VARCHAR(26) NOT NULL,
    triggerpostid VARCHAR(26) NOT NULL DEFAULT '',
    responsepostid VARCHAR(26) NOT NULL DEFAULT '',
    nativeturnid VARCHAR(256) NOT NULL DEFAULT '',
    driverkind VARCHAR(32) NOT NULL,
    model VARCHAR(128) NOT NULL DEFAULT '',
    status VARCHAR(32) NOT NULL,
    errorcode VARCHAR(128) NOT NULL DEFAULT '',
    errormessage TEXT NOT NULL DEFAULT '',
    usage JSONB NOT NULL DEFAULT '{}'::jsonb,
    startedat BIGINT NOT NULL DEFAULT 0,
    completedat BIGINT NOT NULL DEFAULT 0,
    createat BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agentruns_thread_createat
    ON agentruns (agentthreadid, createat ASC);

CREATE INDEX IF NOT EXISTS idx_agentruns_responsepostid
    ON agentruns (responsepostid)
    WHERE responsepostid <> '';

CREATE INDEX IF NOT EXISTS idx_agentruns_status
    ON agentruns (status);

CREATE TABLE IF NOT EXISTS agentturnitems (
    id VARCHAR(26) PRIMARY KEY,
    runid VARCHAR(26) NOT NULL,
    ordinal INTEGER NOT NULL DEFAULT 0,
    nativeitemid VARCHAR(256) NOT NULL DEFAULT '',
    kind VARCHAR(32) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT '',
    title VARCHAR(512) NOT NULL DEFAULT '',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    createat BIGINT NOT NULL,
    updateat BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agentturnitems_run_ordinal
    ON agentturnitems (runid, ordinal ASC, createat ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentturnitems_run_nativeitemid
    ON agentturnitems (runid, nativeitemid)
    WHERE nativeitemid <> '';

CREATE TABLE IF NOT EXISTS agentruntimerequests (
    id VARCHAR(26) PRIMARY KEY,
    runid VARCHAR(26) NOT NULL,
    agentthreadid VARCHAR(26) NOT NULL,
    nativerequestid VARCHAR(256) NOT NULL DEFAULT '',
    kind VARCHAR(32) NOT NULL,
    status VARCHAR(32) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    response JSONB NOT NULL DEFAULT '{}'::jsonb,
    createat BIGINT NOT NULL,
    resolvedat BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_agentruntimerequests_thread_status
    ON agentruntimerequests (agentthreadid, status, createat ASC);

CREATE INDEX IF NOT EXISTS idx_agentruntimerequests_run_createat
    ON agentruntimerequests (runid, createat ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agentruntimerequests_run_nativereqid
    ON agentruntimerequests (runid, nativerequestid)
    WHERE nativerequestid <> '';
