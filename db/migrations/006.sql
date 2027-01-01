ALTER TABLE audit
  ADD COLUMN correlation_id uuid,
  ADD COLUMN credential_generation integer,
  ADD COLUMN revision integer,
  ADD COLUMN order_state text,
  ADD COLUMN frozen boolean;
CREATE INDEX audit_workspace_page ON audit(tenant,id DESC);
CREATE INDEX audit_subject_page ON audit(tenant,subject,id DESC);
CREATE FUNCTION capture_audit_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Capture the state inside the originating transaction. Old entries stay untouched.
  NEW.recorded := clock_timestamp();
  IF NEW.actor IS NOT NULL THEN
    SELECT generation INTO NEW.credential_generation FROM credentials
      WHERE tenant=NEW.tenant AND id=NEW.actor;
  END IF;
  IF NEW.event='/v1/organization/freeze' THEN
    SELECT frozen INTO NEW.frozen FROM organizations WHERE id=NEW.tenant;
  ELSE
    SELECT o.revision,o.state INTO NEW.revision,NEW.order_state
    FROM orders o WHERE o.tenant=NEW.tenant AND o.id=coalesce(
      (SELECT source FROM payments WHERE tenant=NEW.tenant AND id=NEW.subject),
      (SELECT invoice FROM links WHERE tenant=NEW.tenant AND id=NEW.subject),
      NEW.subject
    );
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_snapshot BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION capture_audit_snapshot();
CREATE INDEX audit_request_lookup ON audit(tenant,correlation_id) WHERE correlation_id IS NOT NULL;
