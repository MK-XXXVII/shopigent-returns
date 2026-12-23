-- Preserve existing portal availability. Setup progress never gates normal operations.
ALTER TABLE "Shop" ADD COLUMN "setupRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "setupStep" INTEGER NOT NULL DEFAULT 0 CHECK ("setupStep" BETWEEN 0 AND 7),
  ADD COLUMN "setupPaused" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "setupSample" TEXT,
  ADD COLUMN "exchangeRequests" BOOLEAN NOT NULL DEFAULT true;
