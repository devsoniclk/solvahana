# Embedded sandbox recovery

Use this offline procedure for a trusted local PGlite workspace on macOS or Linux with Node 24 and tar. Saving or restoring requires an exclusive maintenance window. All operations need enough memory to hold several copies of a compressed archive. The encrypted file limit is 256 MiB. Standalone PostgreSQL and Docker volumes require a separate backup procedure.

## Save

1. Stop the API and worker cleanly. Keep the existing workspace intact. Build with `npm run build`.
2. Generate a dedicated 32-byte random key once, for example with `openssl rand -hex 32` in a private terminal. Store it separately in your secret manager and inject it as `SOLVAHANA_BACKUP_KEY`. Never put the value in the command line or a repository.
3. Choose a new output name in a private directory outside the checkout. Run the following command.

```sh
npm run recovery -- save /private/backups/sandbox-001.svb
```

The command takes the same lock as the server. It archives the embedded database and checkout link secret, then encrypts the compressed data with AES-256-GCM and a fresh nonce. It excludes plaintext API key delivery files. Existing destinations are never overwritten. Keep the key and archive available for the restore drill. Record the source version and backup time separately.

## Verify an archive without stopping the service

Run from the repository root after `npm run build`. Use a trusted archive, set `SOLVAHANA_BACKUP_KEY` through your secret manager and leave `DATABASE_URL` and `CHECKOUT_SECRET` unset. Ensure the system temporary directory has room for the uncompressed database and migrations.

```sh
npm run --silent recovery -- verify /private/backups/sandbox-001.svb
```

Verification decrypts the archive into a private temporary workspace, applies this build’s migrations there, closes and reopens the copy, and checks for identical reconciliation reports. It keeps the restore hold in place and never starts a worker. The command removes the copy on normal completion and handled errors. After a forced shutdown, check the system temporary directory for leftover `solvahana-verify-` directories containing private data.

| Exit | Meaning | Action |
| --- | --- | --- |
| 0 | The restored database reopened consistently and no payment mismatches were detected. | Check `processing` for pending work before planning a restore. |
| 1 | The archive, key, migration, reconciliation or cleanup check failed. | Check the environment and archive before retrying. |
| 2 | The database reopened but payment records require review. | Investigate mismatches before resuming any restored workspace. |

The JSON summary includes `verified`, `blocked`, the schema version after migration, workspace count and aggregate payment counts. It omits workspace IDs, order references and release codes. Verification cannot establish whether the snapshot is current or complete. Independently reconcile the actual restore before release.

## Restore and reconcile

1. Prepare a fresh checkout at the matching version with no `.local` directory. Run `npm ci` and `npm run build`. Keep it isolated from clients. Leave `DATABASE_URL` and `CHECKOUT_SECRET` unset. Supply the backup key through the environment.
2. Restore only trusted archives. Authentication happens before extraction. A persistent hold blocks embedded startup, provisioning and key commands before database access.

```sh
npm run recovery -- restore /private/backups/sandbox-001.svb
unset SOLVAHANA_BACKUP_KEY
npm run recovery -- inspect
```

3. Treat the output as private. The `controls` section lists the workspace freeze, payment limits, agent policy caps and version, unrevoked checkout link count, stored approved payout count, and credential IDs, generations, scopes, expiry and revocation times. Compare those settings with your independent access records. Unrevoked links and approved payouts can still be expired. Compare each tenant's totals and every unresolved payment ID, order reference, amount and state against the original records and independent reconciliation exports. Investigate changes since the backup, including credential revocations and revoked checkout links. Restoring an older database can reinstate old permissions. Keep the original service stopped before switching over.
4. If any mismatch exists, keep the copy isolated. An inconsistent payment blocks release. If extraction fails, preserve the source and retry in another fresh checkout. Never remove the hold manually. A review code is a confirmation of this copy's reported state, not proof that the operator performed the comparison.
5. Only after resolving discrepancies and confirming every pending simulation can safely resume, pass the exact review code to release. Release recomputes the report, records a reconciliation event per tenant and closes the database before lifting the hold.

   The review code also covers the checkout secret and the restored rows in the migration, workspace, credential, order, link, payment, retry, payout history, agent policy and audit tables. The report omits secrets and verifiers. After a data change or an upgrade from an earlier review format, run `inspect` again and compare the new report before releasing. The code cannot establish freshness or detect changes that predate the initial inspection.

```sh
npm run recovery -- release REVIEW_CODE
```

6. Before starting the API, use the owner key commands to revoke stale credentials and issue replacements as needed. Plaintext keys are never restored. Start with `npm run dev`, check `/ready`, then compare queue and volume reports again. The worker resumes immediately at startup.

This procedure does not schedule backups, detect manual database copies, or establish production recovery targets. A database owner can bypass filesystem controls. Keep the restored workspace private throughout review.
