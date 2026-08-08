# EU checkout canary and rollback runbook

Owner: Revenue Reliability

Reviewed: 2026-05-08

1. Start EU payment changes at 10% for 30 minutes.
2. Advance only if conversion delta is under 3 percentage points and payment error rate is under 0.5% in two consecutive five-minute windows.
3. Roll back immediately if either threshold fails.
4. After rollback, require two healthy windows before ending impact.
