-- CreateTable
CREATE TABLE "MetaSystemUserAssets" (
    "metaLoginUserId" TEXT NOT NULL,
    "instagramIds" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetaSystemUserAssets_pkey" PRIMARY KEY ("metaLoginUserId")
);
