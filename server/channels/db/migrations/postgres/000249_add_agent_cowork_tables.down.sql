ALTER TABLE agentschedules
    DROP COLUMN IF EXISTS lastrunclaimat,
    DROP COLUMN IF EXISTS lastrunclaimtoken;

DROP INDEX IF EXISTS idx_agentsecretrequests_secretref;
DROP INDEX IF EXISTS idx_agentsecretrequests_thread_owner_state;
DROP TABLE IF EXISTS agentsecretrequests;

DROP INDEX IF EXISTS idx_agenthtmlartifacts_owner_createat;
DROP TABLE IF EXISTS agenthtmlartifacts;
