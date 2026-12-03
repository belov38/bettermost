DROP INDEX IF EXISTS idx_agentruntimerequests_run_nativereqid;
DROP INDEX IF EXISTS idx_agentruntimerequests_run_createat;
DROP INDEX IF EXISTS idx_agentruntimerequests_thread_status;
DROP TABLE IF EXISTS agentruntimerequests;

DROP INDEX IF EXISTS idx_agentturnitems_run_nativeitemid;
DROP INDEX IF EXISTS idx_agentturnitems_run_ordinal;
DROP TABLE IF EXISTS agentturnitems;

DROP INDEX IF EXISTS idx_agentruns_status;
DROP INDEX IF EXISTS idx_agentruns_responsepostid;
DROP INDEX IF EXISTS idx_agentruns_thread_createat;
DROP TABLE IF EXISTS agentruns;

DROP INDEX IF EXISTS idx_agentthreads_environmentid;
DROP INDEX IF EXISTS idx_agentthreads_owner_archived_updateat;
DROP INDEX IF EXISTS idx_agentthreads_rootpostid;
DROP TABLE IF EXISTS agentthreads;

DROP INDEX IF EXISTS idx_agentproviderinstances_env;
DROP INDEX IF EXISTS idx_agentproviderinstances_env_key;
DROP TABLE IF EXISTS agentproviderinstances;

DROP INDEX IF EXISTS idx_agentenvironments_status_activity;
DROP INDEX IF EXISTS idx_agentenvironments_authtokenhash;
DROP INDEX IF EXISTS idx_agentenvironments_owner_active;
DROP TABLE IF EXISTS agentenvironments;

ALTER TABLE bots DROP COLUMN IF EXISTS isagent;
