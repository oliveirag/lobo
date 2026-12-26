-- Can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "Server" (
    "guildId" TEXT NOT NULL PRIMARY KEY,
    "joinedAt" DATETIME NOT NULL
);
