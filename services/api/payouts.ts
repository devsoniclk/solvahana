import { activeParticipant, validParticipants } from "./participants.js";
import { displayState } from "./reporting.js";
import { z } from "zod";
import { hash, requireThat, order } from "../../packages/core/index.js";
import type { Query } from "./database.js";

export const reviewInput = z.strictObject({
  reviewHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const stopInput = reviewInput.extend({
  expectedState: z.enum(["Draft", "Approved"]),
});

export const revisionInput = reviewInput.extend({ terms: order });

export async function reviewPayout(q: Query, tenant: string, id: string) {
  const [p] = await q(
    `SELECT o.id,o.reference,o.creator,o.revision,o.kind,o.amount::text,o.mint,
 o.recipient,o.description,o.expiry,${displayState} AS state,o.created,o.approved_at,o.approved_by,
 t.single_limit::text,t.daily_limit::text,o.expiry>clock_timestamp() AS current,
 ${activeParticipant("o", "creator")} AS "creatorActive",
 EXISTS(SELECT 1 FROM credentials maker WHERE maker.tenant=o.tenant AND maker.id=o.creator
   AND 'agent:propose'=ANY(maker.scopes)) AS "agentProposed",
 (o.approved_by IS NULL OR ${activeParticipant("o", "approved_by")}) AS "approverActive",
 o.amount<=t.single_limit AND o.amount+(
 SELECT coalesce(sum(other.amount),0) FROM orders other
 WHERE other.tenant=o.tenant AND other.id<>o.id AND other.kind='payout'
 AND ((other.state='Approved' AND other.expiry>now() AND ${validParticipants("other")}) OR
 EXISTS(SELECT 1 FROM payments pay WHERE pay.source=other.id AND pay.created>now()-interval '24 hours'))
 )<=t.daily_limit AS allowed
 FROM orders o JOIN organizations t ON t.id=o.tenant LEFT JOIN payments p ON p.source=o.id AND p.tenant=o.tenant
 WHERE o.tenant=$1 AND o.id=$2 AND o.kind='payout'`,
    [tenant, id],
  );
  requireThat(p, 404, "unavailable");
  const { creator, approved_by, ...visible } = p as {
    creator: string;
    approved_by: string | null;
    revision: number;
    reference: string;
    state: string;
    current: boolean;
    agentProposed: boolean;
    creatorActive: boolean;
    approverActive: boolean;
    allowed: boolean;
    id: string;
    kind: string;
    amount: string;
    mint: string;
    recipient: string;
    description: string;
    expiry: Date;
    created: Date;
    approved_at: Date | null;
    single_limit: string;
    daily_limit: string;
  };
  const feeCeiling = "0";
  const reviewHash = hash(
    JSON.stringify([
      "mock",
      tenant,
      id.toLowerCase(),
      creator,
      p.revision,
      p.reference,
      p.amount,
      p.mint,
      p.recipient,
      p.description,
      new Date(p.expiry).toISOString(),
      feeCeiling,
      p.single_limit,
      p.daily_limit,
    ]),
  );
  return {
    creator,
    approved_by,
    details: { ...visible, reviewHash, feeCeiling },
  };
}

// Stopping an unpaid proposal must remain possible during a freeze or after expiry.
export async function stopPayout(
  q: Query,
  a: { tenant: string; id: string },
  id: string,
  action: "reject" | "withdraw",
  input: z.infer<typeof stopInput>,
) {
  const { creator, details: p } = await reviewPayout(q, a.tenant, id);
  requireThat(
    action === "withdraw" ? creator === a.id : creator !== a.id,
    403,
    action === "withdraw" ? "creator_required" : "separate_reviewer_required",
  );
  requireThat(
    p.reviewHash === input.reviewHash && p.state === input.expectedState,
    409,
    "review_changed",
  );
  requireThat(
    action === "withdraw" || p.state === "Draft",
    409,
    "invalid_state",
  );
  const changed = await q(
    `UPDATE orders SET state='Cancelled',approved_at=NULL,approved_by=NULL
 WHERE tenant=$1 AND id=$2 AND kind='payout' AND revision=$3 AND state=$4
 AND NOT EXISTS (SELECT 1 FROM payments WHERE tenant=$1 AND source=$2)
 RETURNING id`,
    [a.tenant, id, p.revision, input.expectedState],
  );
  requireThat(changed.length === 1, 409, "invalid_state");
}

export async function applyPayout(
  q: Query,
  a: { tenant: string; id: string; frozen: boolean },
  id: string,
  action: string,
  input: z.infer<typeof reviewInput> & { terms?: z.infer<typeof order> },
) {
  requireThat(!a.frozen, 403, "frozen");
  // The credential query holds the organization row lock through commit.
  const {
    creator,
    approved_by,
    details: p,
  } = await reviewPayout(q, a.tenant, id);
  requireThat(p.reviewHash === input.reviewHash, 409, "review_changed");
  const ids = [a.tenant, id, p.revision];
  if (action === "revise") {
    const d = input.terms;
    requireThat(creator === a.id, 403, "creator_required");
    requireThat(d && d.reference === p.reference, 400, "reference_changed");
    requireThat(["Draft", "Approved"].includes(p.state), 409, "invalid_state");
    requireThat(Date.parse(d.expiry) > Date.now(), 400, "expired");
    await q(
      `UPDATE orders SET revision=revision+1,state='Draft',approved_at=NULL,approved_by=NULL,
 amount=$4,mint=$5,recipient=$6,description=$7,expiry=$8 WHERE tenant=$1 AND id=$2 AND revision=$3`,
      [...ids, d.amount, d.mint, d.recipient, d.description, d.expiry],
    );
    return;
  }
  requireThat(p.current, 409, "expired");
  requireThat(p.creatorActive, 409, "creator_inactive");
  requireThat(p.allowed, 403, "limit_exceeded");
  if (action === "approve") {
    requireThat(creator !== a.id, 403, "self_approval");
    requireThat(p.state === "Draft", 409, "invalid_state");
    await q(
      "INSERT INTO payout_approvals(tenant,payout,revision,approver,fingerprint) VALUES($1,$2,$3,$4,$5)",
      [...ids, a.id, p.reviewHash],
    );
    await q(
      "UPDATE orders SET state='Approved',approved_at=now(),approved_by=$4 WHERE tenant=$1 AND id=$2 AND revision=$3",
      [...ids, a.id],
    );
    return;
  }
  requireThat(p.state === "Approved", 409, "approval_required");
  const [approval] = await q(
    `SELECT pa.fingerprint FROM payout_approvals pa JOIN credentials c ON c.id=pa.approver AND c.tenant=pa.tenant
 WHERE pa.tenant=$1 AND pa.payout=$2 AND pa.revision=$3 AND pa.approver=$4 AND c.revoked IS NULL AND c.expires>clock_timestamp() AND 'payouts:approve'=ANY(c.scopes) FOR SHARE OF c`,
    [...ids, approved_by],
  );
  requireThat(approval?.fingerprint === p.reviewHash, 409, "approval_stale");
}
