-- Can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "JiraConnection" (
    "guildId" TEXT NOT NULL PRIMARY KEY,
    "cloudId" TEXT NOT NULL,
    "siteName" TEXT NOT NULL,
    "siteUrl" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
