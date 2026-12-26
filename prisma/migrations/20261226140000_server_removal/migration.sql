-- Can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "ServerRemoval" (
    "guildId" TEXT NOT NULL PRIMARY KEY,
    "removedAt" DATETIME NOT NULL
);

-- DropTable. FeedEvent replaced it, and nothing has read it since.
DROP TABLE IF EXISTS "DevEvent";
