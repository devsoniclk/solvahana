// Only internal SQL aliases can be interpolated here.
type OrderAlias = "o" | "other" | "candidate";
export function activeParticipant(
  order: OrderAlias,
  role: "creator" | "approved_by",
) {
  const scope = role === "creator" ? "payouts:write" : "payouts:approve";
  return `EXISTS (SELECT 1 FROM credentials participant
    WHERE participant.tenant=${order}.tenant AND participant.id=${order}.${role}
    AND participant.revoked IS NULL AND participant.expires>clock_timestamp()
    AND ('${scope}'=ANY(participant.scopes)${role === "creator" ? " OR 'agent:propose'=ANY(participant.scopes)" : ""}))`;
}

export function validParticipants(order: OrderAlias) {
  return `(${activeParticipant(order, "creator")} AND ${activeParticipant(order, "approved_by")})`;
}
