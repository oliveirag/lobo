-- Every statement can run again, so a migration that was cut off can start over.

-- CreateTable
CREATE TABLE IF NOT EXISTS "ModuleChoice" (
    "guildId" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,

    PRIMARY KEY ("guildId", "module")
);

-- What each server turned off. This goes first, so it wins over the data below.
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled")
SELECT c."guildId", m."column2", false
FROM "GuildConfig" c
JOIN (VALUES
    ('sd', 'team'),
    ('ai', 'ai'),
    ('automod', 'automod'),
    ('dev', 'dev'),
    ('fun', 'fun'),
    ('logs', 'logs'),
    ('mod', 'mod'),
    ('roles', 'roles'),
    ('suggestions', 'suggestions'),
    ('utils', 'utils'),
    ('welcome', 'welcome')
) m ON instr(',' || replace(c."disabledModules", ' ', '') || ',', ',' || m."column1" || ',') > 0;

-- Team tools and feeds now start off. Keep them on where a server has data for them.
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'team', true FROM "SdMember";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'team', true FROM "SdSettings";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'team', true FROM "SdDeadline";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'team', true FROM "SdStandup";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'team', true FROM "SdMeeting";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'dev', true FROM "DevFeed";
INSERT OR IGNORE INTO "ModuleChoice" ("guildId", "module", "enabled") SELECT "guildId", 'dev', true FROM "DevSettings";
