ALTER TABLE orders ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0);
-- Existing approvals have no verifiable snapshot. Require a fresh review.
INSERT INTO audit(tenant,subject,event)
SELECT tenant,id,'payout.review_required' FROM orders WHERE kind='payout' AND state='Approved';
UPDATE orders SET state='Draft', approved_at=NULL, approved_by=NULL
WHERE kind='payout' AND state='Approved';
CREATE TABLE payout_revisions (
  tenant uuid NOT NULL, payout uuid NOT NULL, revision integer NOT NULL,
  terms jsonb NOT NULL, recorded timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant,payout,revision),
  FOREIGN KEY(tenant,payout) REFERENCES orders(tenant,id)
);
CREATE TABLE payout_approvals (
  tenant uuid NOT NULL, payout uuid NOT NULL, revision integer NOT NULL,
  approver uuid NOT NULL, fingerprint text NOT NULL, recorded timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant,payout,revision),
  FOREIGN KEY(tenant,payout,revision) REFERENCES payout_revisions(tenant,payout,revision),
  FOREIGN KEY(tenant,approver) REFERENCES credentials(tenant,id)
);
CREATE FUNCTION capture_payout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.kind,OLD.tenant,OLD.creator,OLD.reference,OLD.id) IS DISTINCT FROM
       (NEW.kind,NEW.tenant,NEW.creator,NEW.reference,NEW.id) THEN
      RAISE EXCEPTION 'immutable order identity';
    END IF;
    IF NEW.kind='payout' THEN
      IF NEW.revision<>OLD.revision THEN
        IF NEW.revision<>OLD.revision+1 OR OLD.state NOT IN ('Draft','Approved')
           OR NEW.state<>'Draft' OR NEW.approved_at IS NOT NULL OR NEW.approved_by IS NOT NULL THEN
          RAISE EXCEPTION 'invalid revision';
        END IF;
      ELSIF (OLD.amount,OLD.mint,OLD.recipient,OLD.expiry,OLD.description) IS DISTINCT FROM
            (NEW.amount,NEW.mint,NEW.recipient,NEW.expiry,NEW.description) THEN
        RAISE EXCEPTION 'revision required';
      ELSE
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  IF NEW.kind='payout' THEN
    INSERT INTO payout_revisions(tenant,payout,revision,terms)
    VALUES(NEW.tenant,NEW.id,NEW.revision,to_jsonb(NEW) || jsonb_build_object('amount',NEW.amount::text));
  END IF;
  RETURN NEW;
END $$;
INSERT INTO payout_revisions(tenant,payout,revision,terms)
SELECT tenant,id,revision,to_jsonb(o) || jsonb_build_object('amount',amount::text)
FROM orders o WHERE kind='payout';
CREATE TRIGGER payout_history AFTER INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION capture_payout();
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_revisions FOR EACH STATEMENT EXECUTE FUNCTION prevent_edit();
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_approvals FOR EACH STATEMENT EXECUTE FUNCTION prevent_edit();
