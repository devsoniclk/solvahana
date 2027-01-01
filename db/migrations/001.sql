CREATE TABLE organizations (
 id uuid PRIMARY KEY, name text NOT NULL, frozen boolean NOT NULL DEFAULT false,
 single_limit numeric(20,0) NOT NULL DEFAULT 1000000000 CHECK(single_limit>0),
 daily_limit numeric(20,0) NOT NULL DEFAULT 5000000000 CHECK(daily_limit>0)
);
CREATE TABLE credentials (
 id uuid PRIMARY KEY, tenant uuid NOT NULL REFERENCES organizations,
 verifier text UNIQUE NOT NULL, scopes text[] NOT NULL, expires timestamptz NOT NULL,
 revoked timestamptz, UNIQUE(tenant,id)
);
CREATE TABLE orders (
 id uuid PRIMARY KEY, tenant uuid NOT NULL, creator uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('invoice','payout')),
 reference text NOT NULL, mint text NOT NULL CHECK(mint='MOCK_USD'),
 amount numeric(20,0) NOT NULL CHECK(amount BETWEEN 1 AND 18446744073709551615),
 recipient text NOT NULL, description text NOT NULL, expiry timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'Draft' CHECK(state IN ('Draft','Open','Approved','Processing','Simulated','Cancelled')),
 created timestamptz NOT NULL DEFAULT now(), approved_by uuid, approved_at timestamptz,
 CHECK (creator IS DISTINCT FROM approved_by),
 UNIQUE(tenant,kind,reference), UNIQUE(tenant,id),
 FOREIGN KEY(tenant,creator) REFERENCES credentials(tenant,id),
 FOREIGN KEY(tenant,approved_by) REFERENCES credentials(tenant,id)
);
CREATE INDEX orders_recent ON orders(tenant,created DESC);
CREATE TABLE links (
 id uuid PRIMARY KEY, tenant uuid NOT NULL, invoice uuid UNIQUE NOT NULL,
 verifier text UNIQUE NOT NULL, revoked timestamptz,
 FOREIGN KEY(tenant,invoice) REFERENCES orders(tenant,id)
);
CREATE TABLE payments (
 id uuid PRIMARY KEY, tenant uuid NOT NULL, source uuid UNIQUE NOT NULL,
 created timestamptz NOT NULL DEFAULT now(), simulated_at timestamptz,
 FOREIGN KEY(tenant,source) REFERENCES orders(tenant,id)
);
CREATE INDEX pending ON payments(created) WHERE simulated_at IS NULL;
CREATE TABLE mutations (
 actor uuid NOT NULL, key text NOT NULL, fingerprint text NOT NULL, result uuid NOT NULL,
 PRIMARY KEY(actor,key)
);
CREATE TABLE audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant uuid NOT NULL REFERENCES organizations,
 actor uuid, subject uuid NOT NULL, event text NOT NULL, recorded timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION prevent_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'append only'; END $$;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON audit FOR EACH STATEMENT EXECUTE FUNCTION prevent_edit();
