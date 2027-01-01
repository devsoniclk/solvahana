ALTER TABLE links DROP CONSTRAINT links_invoice_key;
CREATE UNIQUE INDEX one_active_checkout ON links(invoice) WHERE revoked IS NULL;
CREATE INDEX links_by_invoice ON links(tenant,invoice);
