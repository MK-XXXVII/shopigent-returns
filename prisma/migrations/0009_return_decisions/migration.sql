-- AlterTable
ALTER TABLE "ReturnRequest" ADD COLUMN     "operation" TEXT,
ADD COLUMN     "operationKey" TEXT,
ADD COLUMN     "policyReview" JSONB,
ADD COLUMN     "refundCurrency" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_operationKey_key" ON "ReturnRequest"("operationKey");
