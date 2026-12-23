CREATE TABLE "PortalUsage" (
  "id" SERIAL PRIMARY KEY,
  "shop" TEXT NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL,
  "units" INTEGER NOT NULL CHECK ("units" > 0)
);
CREATE INDEX "PortalUsage_shop_submittedAt_idx" ON "PortalUsage"("shop", "submittedAt");

-- Only prior portal cases with submission evidence, not imported or seeded records.
INSERT INTO "PortalUsage" ("shop", "submittedAt", "units")
SELECT r."shop", r."createdAt", COUNT(*)::integer
FROM "ReturnRequest" r
WHERE r."createdAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '62 days'
  AND EXISTS (SELECT 1 FROM "DecisionLog" l WHERE l."returnId" = r."id"
    AND l."actor" = 'policy' AND l."action" = 'policy_review')
GROUP BY r."shop", r."createdAt";
