-- Owner email transfer: an ADMIN moves their own Profile to another Supabase login.
-- "pendingProfileId" equals "profileId" while pending and is NULL once accepted: one pending transfer per profile.
CREATE TABLE "OwnerTransfer" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "pendingProfileId" TEXT,
    "fromSupabaseUserId" TEXT NOT NULL,
    "toSupabaseUserId" TEXT,
    "newEmail" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerTransfer_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OwnerTransfer_pendingProfileId_key" ON "OwnerTransfer"("pendingProfileId");
CREATE UNIQUE INDEX "OwnerTransfer_tokenHash_key" ON "OwnerTransfer"("tokenHash");
CREATE INDEX "OwnerTransfer_fromSupabaseUserId_idx" ON "OwnerTransfer"("fromSupabaseUserId");
CREATE INDEX "OwnerTransfer_newEmail_idx" ON "OwnerTransfer"("newEmail");

-- Same reason as 20261117180000_enable_rls_public: Supabase exposes the public schema to the anon and authenticated
-- roles. RLS with no policies denies them everything; the backend connects as the table owner and is unaffected.
ALTER TABLE "OwnerTransfer" ENABLE ROW LEVEL SECURITY;
