-- Isolate customer-facing copy from label credentials and fraud settings.
ALTER TABLE "Shop" ADD COLUMN "portalBranding" JSONB,
  ADD COLUMN "portalRevision" INTEGER NOT NULL DEFAULT 0;
