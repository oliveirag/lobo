-- Every statement can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "FeedConnection" (
    "guildId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "addressHash" TEXT NOT NULL,
    "webhook" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("guildId", "source")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FeedEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "guildId" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "bodyHash" TEXT,
    "source" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "actor" TEXT,
    "actorName" TEXT,
    "title" TEXT NOT NULL,
    "url" TEXT,
    "detail" TEXT,
    "count" INTEGER,
    "stream" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FeedConnection_addressHash_key" ON "FeedConnection"("addressHash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FeedEvent_guildId_bodyHash_idx" ON "FeedEvent"("guildId", "bodyHash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FeedEvent_guildId_createdAt_idx" ON "FeedEvent"("guildId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FeedEvent_guildId_source_key_stream_idx" ON "FeedEvent"("guildId", "source", "key", "stream");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FeedEvent_guildId_deliveryId_key" ON "FeedEvent"("guildId", "deliveryId");

-- Each server gets its own copy of the events for what it follows. The order matters: "back to green" goes by id.
INSERT OR IGNORE INTO "FeedEvent" ("guildId", "deliveryId", "source", "kind", "key", "actor", "actorName", "title", "url", "detail", "count", "stream", "createdAt")
SELECT f."guildId", e."deliveryId", e."source", e."kind", e."key", e."actor", e."actorName", e."title", e."url", e."detail", e."count", e."stream", e."createdAt"
FROM "DevEvent" e
JOIN "DevFeed" f ON f."source" = e."source" AND f."key" = e."key"
ORDER BY e."id", f."id";

-- Posts still waiting point at the old event. Point each at its server's own copy.
UPDATE "Job"
SET "payload" = json_object('feedEventId', n."id", 'channelId', json_extract("Job"."payload", '$.channelId'))
FROM "DevEvent" e
JOIN "FeedEvent" n ON n."deliveryId" = e."deliveryId"
WHERE "Job"."type" = 'dev.notify'
  AND "Job"."status" IN ('pending', 'running')
  AND e."id" = json_extract("Job"."payload", '$.eventId')
  AND n."guildId" = "Job"."guildId";

-- The rest are for feeds that were removed since, so there is nothing left to post.
DELETE FROM "Job"
WHERE "type" = 'dev.notify'
  AND "status" IN ('pending', 'running')
  AND json_extract("payload", '$.eventId') IS NOT NULL;
