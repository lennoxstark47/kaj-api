# Kaj API

The server for Kaj, a small Jira-like project tracker. Node, Express, Drizzle and PostgreSQL. The web app is in `kaj-web`, and the product documents are in the folder above both.

## Start

You need Node 22.18 or later. Keep `kaj-api` and `kaj-web` side by side in one folder.

```sh
cd kaj-api && npm install
cd ../kaj-web && npm install
npm run dev:local
```

Open http://localhost:5173 and sign in as `priya@example.com` with `sample password`.

The last command writes `kaj-api/.env`, starts a private PostgreSQL on port 5439, adds sample data, and runs the API (port 4000) and the web app. The database stays in `kaj-api/.pgdata`. Delete that folder to start again.

Emails are written to `.outbox` instead of being sent. Look there for invitation and password links.

### With another PostgreSQL

1. Copy `.env.example` to `.env` and fill in `KAJ_SECRET`, `DATABASE_URL` and `DATABASE_ADMIN_URL`. Choose a new password for each of the two database users.
2. Create those two users, once: `DATABASE_SUPERUSER_URL=postgresql://… npm run db:bootstrap`. The superuser address is not needed again, so don't save it.
3. `npm run db:migrate`, then `npm run db:seed` if you want sample data. It prints the password.
4. In `kaj-web`, run `npm run dev:all`.

`docker compose up -d` starts a PostgreSQL that fits `.env.example`. Its superuser address is `postgresql://postgres:postgres@127.0.0.1:5439/kaj`.

## Commands

| Command               | What it does                                                              |
| --------------------- | ------------------------------------------------------------------------- |
| `npm run check`       | Types, lint, formatting and all tests. The tests start their own database |
| `npm run dev`         | The API alone, using `.env`                                               |
| `npm run openapi`     | Rewrites `openapi.json`. Then run `npm run api:types` in `kaj-web`        |
| `npm run db:generate` | Writes a migration after a change to `src/db/schema.ts`                   |
| `npm run ai:compare`  | Asks AI models the same questions and counts right answers. Costs a cent  |
| `npm run kaj`         | Lists the commands that create, suspend and resume a workspace            |

## Connect Claude Code

Sign in, open **Claude connection**, and create a token. The page shows a command to paste, such as:

```sh
claude mcp add --transport http kaj http://localhost:5173/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

The tools are described in `docs/02-mcp-server.md`.

## Run it in production

[deploy/DEPLOY.md](deploy/DEPLOY.md) leads to the guides for development (branch `dev`) and production (branch `prod`) on a server with Docker, step by step. The web app goes on S3 and CloudFront: see `deploy/CLOUDFRONT.md` in `kaj-web`. Where attached files are kept, and how to back them up: [deploy/ATTACHMENTS.md](deploy/ATTACHMENTS.md).

GitHub Actions checks every pull request and deploys pushes to `dev` and `prod`: [deploy/PIPELINE.md](deploy/PIPELINE.md).

## How it is arranged

- `src/http` turns requests into calls and answers. It holds no rules.
- `src/mcp` holds the tools Claude uses. They translate too, and call the same services.
- `src/services` holds every rule, permission and database query. The lint refuses a database import anywhere else.
- `src/contract` describes requests and answers. `openapi.json` is generated from it.
- `src/db` holds the tables, migrations and policies.

Every tenant query runs inside `withWorkspace`, and PostgreSQL's own policies hide other workspaces even if a query forgets. The server refuses to start if its database user could get past them.

A new route goes in `src/http/routes.ts` with its permission, and in `tests/route-cases.ts`. The tests fail until it is in both. A new tool goes in `src/mcp/tools.ts` and `tests/tool-cases.ts` in the same way.
