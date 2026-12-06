-- S6 x N7: an owner-approved decision whose step still needs approval is either scheduled for the owner's signature (approval_scheduled)
-- or stopped by the policy with no approval service to take it (blocked_by_policy); it no longer stays 'approved' with nothing executed.
-- Lane M range 020-029.

ALTER TABLE pending_decisions DROP CONSTRAINT IF EXISTS pending_decisions_status_check;
ALTER TABLE pending_decisions ADD CONSTRAINT pending_decisions_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'superseded', 'approval_scheduled', 'blocked_by_policy'));
