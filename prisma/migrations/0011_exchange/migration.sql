-- Exchange intent is part of the parent case and follows its existing erasure lifecycle.
ALTER TABLE "ReturnRequest" ADD COLUMN "exchange" JSONB,
  ADD COLUMN "exchangedValue" DECIMAL(14,3), ADD COLUMN "exchangedCurrency" TEXT;
