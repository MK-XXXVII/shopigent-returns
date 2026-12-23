-- Short-lived ownership for refreshes shared by independent app processes.
ALTER TABLE "Session" ADD COLUMN "refreshClaim" TEXT,
                      ADD COLUMN "refreshClaimUntil" TIMESTAMP(3);
