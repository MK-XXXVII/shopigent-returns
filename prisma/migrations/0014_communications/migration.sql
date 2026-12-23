-- Merchant-approved plain text only. Never store per-customer renders.
ALTER TABLE "Shop" ADD COLUMN "notices" JSONB,
  ADD COLUMN "noticesRevision" INTEGER NOT NULL DEFAULT 0;
