CREATE FUNCTION protect_payment_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('Processing','Simulated') AND
     ((to_jsonb(OLD) - 'state') IS DISTINCT FROM (to_jsonb(NEW) - 'state')
      OR (NEW.state <> OLD.state AND NOT (OLD.state='Processing' AND NEW.state='Simulated'))) THEN
    RAISE EXCEPTION 'payment terms are final';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_payment_terms BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION protect_payment_terms();
CREATE FUNCTION protect_payment_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.simulated_at IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM orders WHERE tenant=NEW.tenant AND id=NEW.source AND state='Processing'
    ) THEN
      RAISE EXCEPTION 'payment requires a processing order';
    END IF;
  ELSIF OLD.simulated_at IS NOT NULL OR NEW.simulated_at IS NULL OR NEW.simulated_at < OLD.created
     OR (OLD.id,OLD.tenant,OLD.source,OLD.created) IS DISTINCT FROM (NEW.id,NEW.tenant,NEW.source,NEW.created)
     OR NOT EXISTS (SELECT 1 FROM orders WHERE tenant=OLD.tenant AND id=OLD.source AND state='Simulated') THEN
    RAISE EXCEPTION 'invalid payment completion';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_payment_record BEFORE INSERT OR UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION protect_payment_record();
CREATE TRIGGER keep_payments BEFORE DELETE OR TRUNCATE ON payments FOR EACH STATEMENT EXECUTE FUNCTION prevent_edit();
