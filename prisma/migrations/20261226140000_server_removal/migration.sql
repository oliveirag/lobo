-- Can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "ServerRemoval" (
    "guildId" TEXT NOT NULL PRIMARY KEY,
    "removedAt" DATETIME NOT NULL
);

-- DropTable. FeedEvent replaced it, and nothing has read it since.
DROP TABLE IF EXISTS "DevEvent";

-- Automod used to save which site a blocked link went to. Cases keep only that it was a link.
UPDATE "ModCase" SET "reason" = 'Automod: Posted a link' WHERE "reason" GLOB 'Automod: Posted a link (*)';
