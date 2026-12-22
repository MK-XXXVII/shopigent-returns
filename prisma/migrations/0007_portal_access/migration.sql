-- CreateTable
CREATE TABLE "PortalChallenge" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "contactHash" TEXT NOT NULL,
    "codeHash" TEXT,
    "delivered" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PortalChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PortalSession" (
    "tokenHash" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "contactHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PortalSession_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE INDEX "PortalChallenge_shop_contactHash_createdAt_idx" ON "PortalChallenge"("shop", "contactHash", "createdAt");

-- CreateIndex
CREATE INDEX "PortalChallenge_shop_createdAt_idx" ON "PortalChallenge"("shop", "createdAt");

-- CreateIndex
CREATE INDEX "PortalChallenge_createdAt_idx" ON "PortalChallenge"("createdAt");

-- CreateIndex
CREATE INDEX "PortalSession_expiresAt_idx" ON "PortalSession"("expiresAt");
