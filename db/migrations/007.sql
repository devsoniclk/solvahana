CREATE TABLE agent_policies (
 tenant uuid NOT NULL REFERENCES organizations,
 version integer NOT NULL CHECK(version>0),
 single_cap integer NOT NULL CHECK(single_cap BETWEEN 1 AND 10000000),
 daily_cap integer NOT NULL CHECK(daily_cap BETWEEN single_cap AND 50000000),
 request_cap integer NOT NULL CHECK(request_cap BETWEEN 0 AND 100),
 recorded timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version)
);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON agent_policies
 FOR EACH STATEMENT EXECUTE FUNCTION prevent_edit();
CREATE VIEW current_agent_policy AS
 SELECT org.id AS tenant,coalesce(p.version,0) AS version,
 coalesce(p.single_cap,10000000) AS single_cap,
 coalesce(p.daily_cap,50000000) AS daily_cap,
 coalesce(p.request_cap,100) AS request_cap
 FROM organizations org LEFT JOIN LATERAL (
   SELECT version,single_cap,daily_cap,request_cap FROM agent_policies
   WHERE tenant=org.id ORDER BY version DESC LIMIT 1
 ) p ON true;
CREATE INDEX agent_window ON orders(tenant,created) WHERE kind='payout';
