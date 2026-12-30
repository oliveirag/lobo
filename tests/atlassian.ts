import { randomUUID } from 'node:crypto';

// A small in-memory Atlassian: sign-in, tokens that expire and get replaced, and the Jira calls lobo makes.
// The status codes and error names are what the real one answered on 2026-12-25.

const APP = { clientId: 'test-client-id', clientSecret: 'test-client-secret' };
const CALLBACK = 'https://lobo.test/connect/jira';
const ACCESS_LASTS = 3600_000;
/** How long a replaced renewal token still works. */
const LEEWAY = 10 * 60_000;

export interface FakeIssue {
  key: string;
  summary: string;
  category?: 'new' | 'indeterminate' | 'done';
  /** The status's own name. Its category when left out. */
  status?: string;
  /** Who it's assigned to, by name. */
  assignee?: string;
}

/** Someone with an account on a Jira site. */
interface FakePerson {
  email: string;
  accountId: string;
  /** Their own name in Jira. */
  name?: string;
  /** Keeps the email out of what Jira answers. Its docs say "null", and the other two are treated the same. */
  hides?: 'null' | 'missing' | 'empty';
  app?: boolean;
}

interface FakeSprint {
  name: string;
  goal?: string;
  issues: FakeIssue[];
}

interface Board {
  id: number;
  projects: string[];
  /** Jira calls the boards of team-managed projects "simple". They can have sprints or not. */
  type: 'scrum' | 'simple' | 'kanban';
  sprints: (FakeSprint & { id: number })[] | null;
}

export class FakeJiraSite {
  readonly cloudId = randomUUID();
  readonly url: string;
  readonly people: FakePerson[] = [];
  /** Answers instead of the site when it returns something. Gets the address the way Jira's docs write it. */
  respond: ((url: URL) => Response | undefined) | null = null;
  private readonly boards: Board[] = [];

  constructor(public name: string) {
    this.url = `https://${name.toLowerCase()}.atlassian.net`;
  }

  /** A board with an active sprint. It shows issues from every project in `projects`. */
  sprint(name: string, issues: FakeIssue[], projects = ['APP']): void {
    this.board(projects, [{ name, issues }]);
  }

  /** A board with its active sprints in this order, or null for one that doesn't use sprints. */
  board(projects: string[], sprints: FakeSprint[] | null, type: Board['type'] = 'scrum'): void {
    const id = this.boards.length + 1;
    this.boards.push({ id, projects, type, sprints: sprints?.map((s, i) => ({ ...s, id: id * 100 + i })) ?? null });
  }

  answer(url: URL): Response {
    const own = this.respond?.(url);
    if (own) return own;
    const { pathname: path, searchParams: query } = url;
    if (path === '/rest/api/3/myself') return Response.json({ accountId: 'whoever-signed-in' });
    if (path === '/rest/api/3/user/search') {
      const typed = (query.get('query') ?? '').toLowerCase();
      // The start of a name or an email is enough for Jira.
      const found = this.people.filter((p) => [p.email, p.name ?? ''].some((text) => text.toLowerCase().startsWith(typed)));
      return Response.json(found.map(asJiraUser));
    }
    if (path === '/rest/agile/1.0/board') {
      const boards = this.boards.filter((b) => b.projects.includes(query.get('projectKeyOrId') ?? ''));
      if (boards.length === 0) return Response.json({ errorMessages: ['No project could be found'] }, { status: 400 });
      return Response.json({ values: boards.map(({ id, type }) => ({ id, type })) });
    }
    const [, board] = /^\/rest\/agile\/1\.0\/board\/(\d+)\/sprint$/.exec(path) ?? [];
    if (board) {
      const values = this.boards.find((b) => b.id === Number(board))?.sprints;
      return values ? Response.json({ values }) : Response.json({ errorMessages: ['The board does not support sprints'] }, { status: 400 });
    }
    const [, sprint] = /^\/rest\/software\/1\.0\/sprint\/(\d+)\/issue$/.exec(path) ?? [];
    if (sprint) {
      const [, only] = /^project = "(\w+)"$/.exec(query.get('jql') ?? '') ?? [];
      const issues = this.boards.flatMap((b) => b.sprints ?? []).find((s) => s.id === Number(sprint))?.issues ?? [];
      return Response.json({ issues: issues.filter((i) => !only || i.key.startsWith(`${only}-`)).map(asJiraIssue), isLast: true });
    }
    return new Response(null, { status: 404 });
  }
}

const asJiraUser = ({ email, accountId, name = 'Someone', hides, app }: FakePerson) => ({
  accountId,
  accountType: app ? 'app' : 'atlassian',
  displayName: name,
  ...(hides === 'missing' ? {} : { emailAddress: hides === 'null' ? null : hides === 'empty' ? '' : email }),
});

const asJiraIssue = ({ key, summary, category = 'new', status = category, assignee }: FakeIssue) => ({
  key,
  fields: {
    summary,
    status: { name: status, statusCategory: { key: category } },
    assignee: assignee === undefined ? null : { accountId: `id-${assignee}`, displayName: assignee },
  },
});

/** Someone's Atlassian account, and the Jira sites their sign-in gives access to. */
export interface FakeAccount {
  sites: FakeJiraSite[];
}

interface Grant {
  account: FakeAccount;
  scope: string;
  revoked: boolean;
  access: Map<string, number>;
  /** Renewal tokens that still work, and until when. */
  renewal: Map<string, number>;
}

export class FakeAtlassian {
  readonly app = APP;
  /** Every request lobo made, oldest first, like "POST auth.atlassian.com/oauth/token". */
  readonly requests: string[] = [];
  /** Every token Atlassian handed out. None of them may show up anywhere. */
  readonly secrets: string[] = [];
  /** Answers instead of Atlassian when it returns something. */
  respond: ((url: URL, body: Record<string, string>) => Response | undefined | Promise<Response | undefined>) | null = null;
  private readonly codes = new Map<string, Grant>();
  private readonly grants: Grant[] = [];
  private readonly sites: FakeJiraSite[] = [];

  site(name: string): FakeJiraSite {
    const site = new FakeJiraSite(name);
    this.sites.push(site);
    return site;
  }

  /** What was asked for in a sign-in link. */
  scopes(link: string): string[] {
    return (new URL(link).searchParams.get('scope') ?? '').split(' ');
  }

  /** Opens a sign-in link, accepts, and returns the address Atlassian sends the browser to. */
  signIn(link: string, account: FakeAccount): string {
    const url = new URL(link);
    const query = Object.fromEntries(url.searchParams);
    if (`${url.origin}${url.pathname}` !== 'https://auth.atlassian.com/authorize') throw new Error(`Not a sign-in link: ${link}`);
    const { client_id, redirect_uri, response_type, audience, prompt, scope = '', state } = query;
    if (client_id !== APP.clientId || redirect_uri !== CALLBACK) throw new Error('Atlassian refuses this app or callback');
    if (response_type !== 'code' || audience !== 'api.atlassian.com' || prompt !== 'consent') throw new Error('Wrong sign-in link');
    const grant: Grant = { account, scope, revoked: false, access: new Map(), renewal: new Map() };
    this.grants.push(grant);
    const code = this.secret('code', 1322);
    this.codes.set(code, grant);
    return `${CALLBACK}?${new URLSearchParams({ ...(state ? { state } : {}), code })}`;
  }

  /** What removing the app in their Atlassian account does. */
  revoke(account: FakeAccount): void {
    for (const grant of this.grants) if (grant.account === account) grant.revoked = true;
  }

  async handle(url: URL, init?: RequestInit): Promise<Response | null> {
    if (url.host !== 'auth.atlassian.com' && url.host !== 'api.atlassian.com') return null;
    this.requests.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (!init?.signal) throw new TypeError(`Request to ${url.host} has no time limit`);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
    const own = await this.respond?.(url, body);
    if (own) return own;
    if (url.host === 'auth.atlassian.com') return this.token(url, body);

    const [, token = ''] = /^Bearer (.+)$/.exec(new Headers(init.headers).get('authorization') ?? '') ?? [];
    const grant = this.grants.find((g) => !g.revoked && (g.access.get(token) ?? 0) > Date.now());
    if (!grant) return Response.json({ code: 401, message: 'Unauthorized' }, { status: 401 });
    if (url.pathname === '/oauth/token/accessible-resources') {
      const scopes = grant.scope.split(' ').filter((s) => s !== 'offline_access');
      return Response.json(grant.account.sites.map(({ cloudId, url, name }) => ({ id: cloudId, url, name, scopes, avatarUrl: '' })));
    }
    const [, cloudId, path] = /^\/ex\/jira\/([^/]+)(\/.+)$/.exec(url.pathname) ?? [];
    const site = grant.account.sites.find((s) => s.cloudId === cloudId);
    if (!site || !path) return new Response(null, { status: 404 });
    return site.answer(new URL(`${path}${url.search}`, site.url));
  }

  private token(url: URL, body: Record<string, string>): Response {
    const refuse = (status: number, error: string) => Response.json({ error, error_description: 'refused' }, { status });
    if (url.pathname !== '/oauth/token') return new Response(null, { status: 404 });
    if (body.client_id !== APP.clientId) return refuse(400, 'invalid_client');
    if (body.client_secret !== APP.clientSecret) return refuse(401, 'access_denied');
    if (body.grant_type === 'authorization_code') {
      const grant = this.codes.get(body.code ?? '');
      this.codes.delete(body.code ?? '');
      return grant && body.redirect_uri === CALLBACK ? this.issue(grant) : refuse(403, 'invalid_grant');
    }
    const old = body.refresh_token ?? '';
    const grant = this.grants.find((g) => !g.revoked && (g.renewal.get(old) ?? 0) > Date.now());
    if (!grant) return refuse(403, 'unauthorized_client');
    grant.renewal.set(old, Math.min(grant.renewal.get(old)!, Date.now() + LEEWAY));
    return this.issue(grant);
  }

  private issue(grant: Grant): Response {
    const [access, refresh] = [this.secret('access', 2618), this.secret('refresh', 1942)];
    grant.access.set(access, Date.now() + ACCESS_LASTS);
    grant.renewal.set(refresh, Infinity);
    return Response.json({ access_token: access, refresh_token: refresh, expires_in: ACCESS_LASTS / 1000, scope: grant.scope, token_type: 'Bearer' });
  }

  private secret(kind: string, length: number): string {
    const value = `${kind}-${randomUUID()}-`.padEnd(length, 'x');
    this.secrets.push(value);
    return value;
  }
}
