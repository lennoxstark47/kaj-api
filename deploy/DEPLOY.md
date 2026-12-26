# Deploy Kaj's server

These instructions are for Claude Code running on the server, a Contabo VPS that also runs other projects.

There are two environments, set up separately. **Read this page, then follow only the guide for the one you were asked for.** If you weren't told which, ask. Development comes first.

- [DEPLOY-DEV.md](DEPLOY-DEV.md): development
- [DEPLOY-PROD.md](DEPLOY-PROD.md): production

When an environment works, [PIPELINE.md](PIPELINE.md) makes GitHub update it after each push.

|                        | Development                                                        | Production                                     |
| ---------------------- | ------------------------------------------------------------------ | ---------------------------------------------- |
| Web app, on CloudFront | `https://dev.kaaj.space`                                           | `https://www.kaaj.space`                       |
| API, on this server    | `dev-api.kaaj.space`                                               | `api.kaaj.space`                               |
| Branch                 | `dev`                                                              | `prod`                                         |
| Folder                 | `/root/kaj-api`                                                    | `/opt/kaj/prod`                                |
| Database               | The container that exists already, `kaj-db-server`, database `dev` | A new one, which nothing outside Kaj can reach |

```
CloudFront -> Apache (443, on the server) -> nginx in Docker (127.0.0.1:4100) -> dev-api  -> kaj-db-server
                                                                              -> prod-api -> its own database
```

Apache already has ports 80 and 443 for the other projects, so it only handles HTTPS here. One nginx does the rest for both names. The web app is not on this server, so don't build or serve it here.

Only CloudFront may use the APIs. It proves itself with a secret header, a different one for each environment, and nginx answers 403 to everyone else. The one exception is `/api/v1/health`.

In both guides, do each step's check before going on, and stop and tell the user if a check fails. If the code is already in another folder, use that one and change the paths.

## Rules for both

- **Set up only the environment you were asked for.** For development, don't ask for, create or install anything for production.
- **Never show secrets.** Don't print, `cat` or paste any `.env` file. Don't run `docker compose config` without `-q`, or a full `docker inspect` or `docker exec ... env` on Kaj's containers, because they show them. When the user needs a value, give them the command to run in their own terminal.
- **Never delete data.** No `docker compose down -v`, `docker volume rm`, `docker system prune` or `docker volume prune`.
- **Other projects run here.** Don't stop, restart or change their containers, Apache sites, databases or firewall rules. Reload Apache, never restart it, and only after `sudo apache2ctl configtest` passes.
- **Don't publish other ports.** Kaj needs only `127.0.0.1:4100`.
- Production never uses `kaj-db-server`, and development never uses production's database.
- Don't change Kaj's code here. If the code has a fault, report it to the user.
- Ask before restoring a backup.

## When something is wrong

| What you see                                                     | Likely reason                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "network kaj-prod-web not found"                                 | nginx has not been started. Do step 3 of the development guide                                                                                               |
| "network kaj-dev-db not found"                                   | Do the `docker network` lines in step 5 of the development guide                                                                                             |
| Production's `setup` fails with a password error                 | `.env` was replaced after the database was made. Put the old one back                                                                                        |
| `api` keeps restarting                                           | `docker compose logs api` names the setting                                                                                                                  |
| 502                                                              | The API is down. If it is running, check it is on the `web` network: `docker network inspect kaj-prod-web --format '{{range .Containers}}{{.Name}} {{end}}'` |
| 503                                                              | Apache can't reach nginx. Check that the nginx container is running                                                                                          |
| 403 for everything through CloudFront, except the health address | The `X-Origin-Secret` header is missing or wrong, or belongs to the other environment                                                                        |
| "This request did not come from Kaj" when signing in             | `KAJ_URL` in `.env` isn't the address in the browser, or CloudFront doesn't pass on all headers                                                              |
| Sign-in works but the next page asks again                       | CloudFront doesn't pass on cookies for `/api/*`                                                                                                              |

After changing an `.env` file, run `docker compose up -d` in its folder. The logs hold no passwords, tokens or issue text, so they are safe to share with the user.
