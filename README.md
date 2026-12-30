<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/svg/lobo-lockup-horizontal-reversed.svg">
    <img src="assets/brand/svg/lobo-lockup-horizontal-color.svg" alt="lobo" width="294">
  </picture>
</p>

# lobo

My personal everything bot for Discord.

## Add lobo to a server

For now only I can add my lobo. If you host your own copy, open your app in the Discord Developer Portal, go to OAuth2 → URL Generator, pick
the scopes `bot` and `applications.commands` and the permissions below, then open the link. You need Manage Server in the server you add
him to.

- To talk: View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Embed Links, Read Message History, Add
  Reactions, Send Polls.
- To moderate: Manage Messages, Manage Channels, Manage Roles, Kick Members, Ban Members, Timeout Members, View Audit Log.
- For roles: Manage Roles. For meetings: Create Events.
- Only if failed workflows should ping a role that people can't mention: Mention Everyone.

He also joins with fewer, but whatever needs a missing one won't work. Drag lobo's role above the roles he should give out or moderate.

When he joins, he says hello once, in the server's system channel or the first text channel he can talk in. If he can't talk anywhere,
he stays quiet and everything below still works. If you host your own copy, start it before you add him to a server, or he skips that
first hello.

### Set up lobo

Run `/setup`. It needs Manage Server, and only you see it. Run it again whenever you want to change something.

1. In the menu, tick what should be on. Chat, fun, utilities and moderation work from the start. Team tools and GitHub and Jira posts start off.
2. Logs, suggestions, welcome messages and the deadlines in Team tools need a channel. Press their button and pick one. If lobo can't
   post there, or can't anymore, `/setup` says which permissions he is missing.
3. Automod does nothing until you turn on a rule with `/config automod rule`, and new members get no role until you add one with
   `/config roles autorole-add`.

To stop something, untick it. lobo remembers its settings for when you turn it back on. Weekly meetings then go on with their next
date, so to end one for good, cancel its next date with `/meeting cancel` before you turn Team tools off. A standup that's open closes
without its summary. Everything else is in `/config`, and `/config view` shows how what's on is set up.

### When you remove lobo

- Right away: the server's Jira login and its GitHub and Jira webhook secrets are deleted, and scheduled posts and reminders stop.
- For 30 days: everything else is kept. Add him back in that time and your settings are as you left them. Bans, roles and giveaways that
  ran out meanwhile end then. Reminders, standups, digests and meetings you missed are skipped, and the next ones come as usual.
  Connect GitHub and Jira again, and drag lobo's role back up within a week: until then he can't end roles above it.
- After 30 days: everything lobo saved for the server is deleted. A temporary ban or role that hadn't ended by then stays, so end it
  yourself.

lobo doesn't save chat messages.

## Develop

```bash
cp .env.example .env   # fill in DISCORD_TOKEN, DISCORD_CLIENT_ID, DEV_GUILD_ID, OWNER_IDS
npm install
npm run db:migrate     # creates prisma/dev.db
npm run deploy         # registers slash commands in DEV_GUILD_ID
npm run dev
npm test
```

In the Discord Developer Portal, turn on the Server Members and Message Content intents.

## Add a command

Create one file in `src/modules/<module>/commands/`, then run `npm run deploy`:

```ts
import { SlashCommandBuilder } from 'discord.js';
import { command } from '../../../core/define.js';
import { info } from '../../../core/embeds.js';

export default command({
  data: new SlashCommandBuilder().setName('hello').setDescription('Say hi.'),
  async run({ interaction }) {
    await interaction.reply({ embeds: [info('hi')] });
  },
});
```

To add a module, create `src/modules/<name>/index.ts` that exports `moduleMeta({ name, title, description })`. The title is its name in `/setup`. Add `startsOff: true` to keep it off until a server turns it on, and `turnedOn` for what it does right after that. Put event handlers in `events/`, scheduled job handlers in `jobs/`, its `/config` section in `config.ts`, and its part of `/setup` in `setup.ts`.

## Deploy (Railway)

- Deploy from this repo. Railway builds from `Dockerfile`.
- Add a volume mounted at `/data`.
- Set these env vars: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `OWNER_IDS`, `DATABASE_URL=file:/data/lobo.db`, `NODE_ENV=production`. Set `ENABLED_MODULES` too if you want to limit which modules load.
- On boot the container runs migrations, registers global commands, then starts the bot. The healthcheck is `GET /health`.
- If command registration fails on boot, the bot still starts; commands just stay whatever they were last registered as.

## GitHub and Jira notifications

The `dev` module posts PRs opened/merged, review requests, approvals and change requests, failed workflow runs (and "back to green" when the next run passes), releases, pushes to the default branch (so people know to pull), and Jira issue changes.

Feeds start off in a new server. Turn on **GitHub and Jira posts** in `/setup`.

Each server has its own webhook address and secret for GitHub, and another for Jira, so it only ever sees what was sent to it.

**GitHub.**

1. `/config dev add source:GitHub target:owner/repo channel:#dev`. lobo replies privately with a payload URL, a secret, and the steps.
2. On GitHub: repo Settings → Webhooks → Add webhook, with that URL and secret, content type `application/json`,
   and events: Pull requests, Pull request reviews, Workflow runs, Releases, Pushes.
3. To follow more repos, run `add` again. They all use the same URL and secret, and each one needs the webhook added on GitHub.
   Lost them? Run `add` for the same repo and channel to see them again.

**Jira.** You need to be a Jira admin, or have one add the webhook for you.

1. `/config dev add source:Jira target:APP channel:#dev`. lobo replies privately with a URL, a secret, and the steps.
2. In Jira: Settings → System → WebHooks → create one named after your server, with that URL and secret, the JQL filter from the
   reply, and events: Issue created, Issue updated. Leave any webhook that belongs to another server alone.
3. Create or move an issue to check that it posts. Jira doesn't send a test.
4. To follow more projects, run `add` again, then update the filter in Jira. One webhook covers them all. Update it after a `remove` too.
   Lost the URL or secret? Run `add` for the same project and channel to see them again.

`/config dev reconnect` with `source:GitHub` or `source:Jira` gives you a new URL and secret. The old ones stop working right
away, so use it if they leak, then update every repo, or the webhook in Jira. If a server had feeds from before each server
got its own webhook, run it once for each source to connect them.

Each server can receive 300 deliveries a minute from each source, up to 5 MB each and 30 MB together. At most 300 of a server's
deliveries, from both sources together, can wait to be stored. GitHub doesn't resend what lobo refuses. Jira resends only when
lobo is busy or broken, up to five times, minutes apart.

lobo stores at most 2,000 changes a day for each server, GitHub and Jira together. A day starts at midnight UTC, and a Jira update
with ten changes counts as ten. What comes after that isn't posted and doesn't count in `/progress`. Stored activity is deleted
after 120 days, the longest period `/progress` can show.

If you host lobo yourself, this needs two variables. Without them GitHub and Jira can't be connected, and everything else works. The sprint has
two more, see [Connecting Jira](#connecting-jira).

- `ENCRYPTION_KEY`: 64 hex characters from `openssl rand -hex 32`. It encrypts the saved secrets and logins. If you lose or change it, every server has to reconnect.
- `PUBLIC_URL`: where the internet reaches lobo, like `https://<your-railway-domain>`.

To ping a role when a workflow fails: `/config dev failure-ping role:@Devs` (run it with no role to turn it off).

Pushes to other branches are stored but not posted. Team tools stats use them.

## Team tools

The `team` module is for a group working on a project: who's who, standups, meetings, deadlines, the Jira sprint, and
progress stats. It starts off in a new server; turn on **Team tools** in `/setup`. Stats come
from the GitHub and Jira events above, so set those feeds up first.

- `/team link github:<login> jira:<Jira profile link>`: everyone runs this once so their work counts. Open your profile
  in Jira and copy its address. An email works only if Jira shows it, see [Connecting Jira](#connecting-jira).
  Managers can link others with `member:`. `/team list`, `/team unlink`.
- `/deadline add title date [time]`, `/deadline list`, `/deadline done id`. Reminders go out 7, 2, and 1 day
  before, and a board in the deadlines channel keeps itself current.
- `/meeting create title date time [length] [weekly] [location] [channel]`: posts RSVP buttons, creates a
  Discord event (needs Create Events), and pings everyone going or maybe 1 hour and 10 minutes before.
  Weekly meetings post next week's copy when they start. `/meeting list`, `/meeting cancel id`.
- `/sprint [project]`: the active sprint's to do, in progress, and done, with who owns what. Only for Jira projects the
  server follows. Needs Jira connected, see below.
- `/progress [member] [days]`: commits, PRs, reviews, Jira issues done, and standup attendance.
- `/standup config channel time [days] [summary-after]`: posts a standup with a button that opens a form (done,
  today, blockers). The summary posts later and flags who's missing and who's blocked. `/standup off` stops it,
  `/standup open|close` runs today's by hand.

Settings live in `/config team`:

- `digest channel [day] [time]`: a weekly post of who did what and what's due. `digest-off` stops it.
- `digest-ai enabled`: adds a short AI-written status paragraph on top of the digest (needs `GEMINI_API_KEY`).
- `deadlines channel`: where deadline reminders and the board go.
- `timezone zone`: for schedules and the dates people type. Defaults to America/New_York.
- `jira`: connects the server's Jira, shows which site is connected, or disconnects it.
- `show`: current settings.

### Connecting Jira

`/sprint`, the sprint in chat, and finding people by email in `/team link` read from the Jira the server is connected to.

1. A manager runs `/config team jira`, presses **Connect Jira** and signs in at Atlassian. The link is only for them, works
   once, and lasts 10 minutes.
2. The page shows a code. They press **Enter code** in Discord and type it in. With several Jira sites, they then pick one.

lobo only gets read access, to what that person can see. Members only see sprints of projects the server follows with
`/config dev add`, and only that project's issues. If another Jira site sends the updates for a project, `/sprint` refuses
it. **Disconnect** deletes the saved login. If Jira stops accepting it, or nothing used it for 90 days, a manager has to
sign in again.

In `/team link`, a Jira profile link always works, also without Jira connected. An email works only if Jira shows lobo an
account with exactly that email. Atlassian hides most emails from apps, often all but the one of the person who connected
Jira, so most people need the profile link. An email that doesn't match never replaces an account that is already linked.

If you host lobo yourself, this also needs `ENCRYPTION_KEY` and `PUBLIC_URL` from above, and an app at
[Atlassian](https://developer.atlassian.com/console/myapps/) (OAuth 2.0, resource-level access):

- Callback URL: `https://<your-railway-domain>/connect/jira`.
- Jira API permissions: `read:jira-user`, `read:board-scope:jira-software`, `read:project:jira`,
  `read:sprint:jira-software`, `read:issue-details:jira` and `read:jql:jira`.
- `ATLASSIAN_CLIENT_ID` and `ATLASSIAN_CLIENT_SECRET`: from the app's settings.

Until you turn on sharing for the app, only your own Atlassian account can sign in. That's why `/setup` only points people in `OWNER_IDS`
to the sign-in.

## AI

The `ai` module answers in Gui's voice with Gemini. Set `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`,
default `gemini-2.5-flash`).

- `/ask question`: answers in the channel. It reads the last 15 messages there for context.
- @mention lobo in your message to talk to it. Replying to one of its messages without tagging it gets no answer.
- It also sees the server's deadlines, recent activity from its feeds, and the active sprint if Jira is connected and
  Team tools are on.

It's on in every channel. Turn it off in one with `/config ai channel #channel enabled:false` (threads follow
their channel). `/config ai cooldown seconds` sets the per-person wait (default 20s, owners skip it).

## Moderation

The `mod` module. Every action gets a case number, a DM to the person (turn off with `/config mod dm`), and a
post in the modlog channel if `logs` has one.

- `/ban user [reason] [duration] [delete]` (a duration makes it a temp ban), `/unban`, `/kick`,
  `/timeout user duration`, `/untimeout`.
- `/warn user reason`, `/warnings user`, `/delwarn case`, `/clearwarns user`. `/config mod escalate warns action
  [duration]` punishes automatically at a warn count.
- `/note add|list`, `/modlog case|edit|history`.
- `/purge count [user] [bots] [links] [match]`, `/lock`, `/unlock`, `/slowmode delay`.

Bans made in Discord's own menu still get a case (the moderator shows up if lobo has View Audit Log).

## Logs

The `logs` module. Route each kind to a channel with `/config logs set kind channel` (or `all`):
`messages` (edits, deletes, purges), `members` (joins, leaves), `roles` (role and nickname changes), `voice`,
and `modlog` (cases). `/config logs off kind` stops one. `/config logs ignore #channel` toggles a channel or
category off the message and voice logs (threads inside it too).

## Automod

The `automod` module. Every rule is off until you turn it on with `/config automod rule name enabled [action]
[limit] [duration]`: `spam`, `duplicates`, `invites`, `links`, `words`, `mentions`, `caps`, `newaccount`.
Actions are delete, warn (counts toward escalation), timeout, or kick. Message rules always delete first, and
only the first hit in a burst gets punished. Edited messages get re-checked too (all rules but spam and
duplicates).

`words-add|words-remove`, `allow-link|disallow-link`, and `exempt role|channel` tune it. Anyone with Manage
Messages is never checked. `/config automod show` lists what each rule's limit means.

## Roles

The `roles` module.

- `/rolepanel create title [description] [style] [one-only] [channel]` posts a panel (buttons or a dropdown),
  then `/rolepanel add panel role [label] [emoji]`, `remove`, `delete`, `list`. Clicking toggles the role.
  One-only panels (like colors) swap roles instead: picking one takes away the others from that panel.
  `/rolepanel one-only panel enabled` flips an existing panel.
- `/reactionrole add message emoji role` (paste a message link), `remove`, `list`.
- `/role add|remove user role`, `/role info role`, `/temprole user role duration`.
- `/config roles autorole-add role [for]` gives a role to everyone who joins (people or bots). Waits for
  membership screening if the server uses it.

lobo can only hand out roles below its own top role, and mods can only set up roles below theirs.

## Welcome

The `welcome` module. Set it up in `/config welcome`:

- `join channel [message] [embed]`, `leave channel [message] [embed]`, `dm [message]`. Messages take
  `{user}`, `{username}`, `{server}`, `{count}`. Only the new member gets pinged. Preview with `/welcome test`.

## Suggestions

The `suggestions` module. `/config suggestions channel #channel [threads]` turns it on. `/suggest idea [anonymous]` posts
there with 👍/👎 buttons (one vote each, click again to take it back) and a discussion thread.
`/suggestion approve|deny|consider number [reason]` updates the post and tells the author. Approving or denying
closes voting. Anonymous suggestions hide the author's name; their verdict comes by DM only.

## Fun

The `fun` module. No setup.

- `/coinflip` flips a coin.
- `/dog` posts a random dog picture from dog.ceo.
- `/trivia [category] [difficulty]` from Open Trivia DB: everyone gets one guess, the answer and who got it
  show after 20 seconds.
- `/tictactoe [opponent]` with buttons. Leave opponent empty to play lobo, which doesn't lose. The game lives
  in the buttons, so it survives restarts.

## Utilities

The `utils` module. No setup.

- `/remind set when about [dm]` pings you in the channel (or DMs you) later, like `when: 1h30m`. If the channel is
  gone it DMs you instead. `/remind list` and `/remind delete id`. Up to 25 going at once, a year out max.
- `/poll question answers [hours] [multi]` posts a native Discord poll. Split answers with `|` (or commas).
  Default 24 hours, max 768. lobo needs Send Polls.
- `/giveaway start prize duration [winners] [channel]` posts a giveaway people enter with a 🎉 button (click again
  to back out). It ends on its own and pings the winners; people who left the server can't win.
  `/giveaway end number` ends it early, `/giveaway reroll number [count]` draws someone who hasn't won yet, and
  `/giveaway list` shows what's running. Needs Manage Server.
