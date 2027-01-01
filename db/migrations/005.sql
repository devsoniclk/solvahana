ALTER TABLE credentials ADD COLUMN generation integer NOT NULL DEFAULT 1 CHECK (generation > 0);
CREATE INDEX credentials_by_tenant ON credentials(tenant,expires);
