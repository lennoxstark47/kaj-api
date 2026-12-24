# Deploy Kaj's server

These instructions are for Claude Code running on the server, a Contabo VPS with Ubuntu or Debian. Work through the steps in order. Do each step's check before going on, and stop and tell the user if a check fails.

## What you are building

```
Browser and Claude Code
        |
   CloudFront  https://KAJ_URL
        |-- everything else --> S3 (the web app; the user does this part)
        |-- /api/*, /mcp -----> this server, https://API_DOMAIN
                                   Caddy (HTTPS) -> API -> PostgreSQL
```

Three containers run here, from `deploy/compose.yml`: `caddy`, `api` and `db`. A fourth, `setup`, prepares the database and stops. The web app is not on this server, so don't build or serve it here.

Only CloudFront may use the API. It proves itself with a secret header, and Caddy answers 403 to everyone else. The one exception is `/api/v1/health`.

## Rules

- **Never show secrets.** Don't print, `cat` or paste `deploy/.env`, and don't run `docker compose config` without `-q` or `docker inspect` on these containers, because both show it. When the user needs a value, give them the command to run in their own terminal.
- **Never delete data.** No `docker compose down -v`, `docker volume rm` or `docker system prune --volumes`. The database is in the volume `kaj_db-data`.
- **Don't get locked out.** Before changing the firewall, find the port SSH really uses and allow it first.
- **Don't publish other ports.** PostgreSQL and port 4000 must not be reachable from outside.
- If something else already runs on this server, leave it alone. If it uses port 80 or 443, stop and ask.
- Don't change Kaj's code here. If the code has a fault, report it to the user.
- Ask before restarting the server or restoring a backup.

## Ask the user first

Ask for all of these in one message:

| Value                                                             | Example                                |
| ----------------------------------------------------------------- | -------------------------------------- |
| `KAJ_URL`, the address people will type. It belongs to CloudFront | `https://kaj.example.com`              |
| `API_DOMAIN`, a different name for this server                    | `kaj-api.example.com`                  |
| An email address for certificate warnings                         | `admin@example.com`                    |
| The branch or tag of `kaj-api` to deploy                          |                                        |
| Workspace: company name, short name for addresses, time zone      | `Example Ltd`, `example`, `Asia/Dhaka` |
| First admin: name and email                                       |                                        |
| Email sending (SMTP), if they have it. It can be added later      |                                        |

## 1. Prepare the server

1. Look before changing anything: `cat /etc/os-release`, `free -h`, `df -h`, `sudo ss -tlnp`, `docker ps`. You need about 2 GB of memory and 10 GB of free disk.
2. If Docker is missing, install Docker Engine and the Compose plugin from Docker's own apt repository, following https://docs.docker.com/engine/install/. Don't use the `docker.io` package or snap.
3. Allow SSH, 80 and 443 in the firewall. Port 80 is needed to get the certificate. Docker's published ports go around `ufw`, so `ufw` alone doesn't protect a container. Kaj publishes only 80 and 443.

**Check:** `docker compose version` works, and nothing else listens on 80 or 443.

## 2. Point the domain here

The user adds an `A` record for `API_DOMAIN` with this server's public IPv4 address. If their DNS is on Cloudflare, it must be "DNS only". There must be no `AAAA` record, unless it is this server's own working IPv6 address.

**Check:** `dig +short A API_DOMAIN` gives this server's address (`curl -4 -s https://ifconfig.me`), and `dig +short AAAA API_DOMAIN` is empty or right. Don't start Caddy before this, because failed tries count against Let's Encrypt's limits.

## 3. Get the code

The repository is `git@github.com:lennoxstark47/kaj-api.git`. If the server can't read it:

1. `ssh-keygen -t ed25519 -f ~/.ssh/kaj_deploy -N "" -C kaj-server`
2. Show the user `~/.ssh/kaj_deploy.pub`. They add it on GitHub under the repository's Settings, Deploy keys, **without** write access.
3. Clone with it:

```sh
sudo mkdir -p /opt/kaj && sudo chown "$USER" /opt/kaj
GIT_SSH_COMMAND="ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes" \
  git clone --branch BRANCH git@github.com:lennoxstark47/kaj-api.git /opt/kaj/kaj-api
cd /opt/kaj/kaj-api
git config core.sshCommand "ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"
```

**Check:** `ls deploy/compose.yml Dockerfile` finds both. If not, the branch is wrong.

## 4. Make the settings

```sh
cd /opt/kaj/kaj-api/deploy
./make-env.sh https://kaj.example.com kaj-api.example.com admin@example.com
```

It writes `deploy/.env` with new random secrets and shows none of them. `KAJ_URL` must be exactly what people see in the browser, or every sign-in is refused.

For email, the user puts `SMTP_URL` and `MAIL_FROM` in `deploy/.env` themselves, with an editor. The file explains the format. Use port 587 or 465.

**Check:** `docker compose config -q` prints nothing, and `ls -l .env` shows `-rw-------`.

## 5. Start

```sh
docker compose build --pull
docker compose up -d
docker compose ps -a
```

**Check, all of these:**

- `db`, `api` and `caddy` are up, with `db` and `api` healthy. `setup` shows `Exited (0)`.
- `docker compose logs setup` ends with "The database is up to date."
- `curl -s https://API_DOMAIN/api/v1/health` gives `{"ok":true}` with a valid certificate. The certificate can take a minute.
- `curl -s -o /dev/null -w '%{http_code}\n' https://API_DOMAIN/api/v1/me` gives `403`. This proves the API is closed to everyone but CloudFront.
- `sudo ss -tlnp` shows no 5432 or 4000 open to the outside.

## 6. Create the workspace

This shows the admin's password once, so the **user** runs it in their own terminal, not you. Fill in their answers and give them the command:

```sh
cd /opt/kaj/kaj-api/deploy
docker compose run --rm setup node dist/cli.js workspace create \
  --slug example --name "Example Ltd" --time-zone Asia/Dhaka \
  --admin-email admin@example.com --admin-name "Their Name"
```

**Check:** the user confirms it said "Created", and that they saved the password.

## 7. Backups

```sh
sudo ./backup.sh
sudo ./test-restore.sh /var/backups/kaj/THE_NEW_FILE.dump
```

The second command restores the file into a separate temporary database and counts the rows. It doesn't touch Kaj's own database.

Then make it nightly:

```sh
echo '30 20 * * * root /opt/kaj/kaj-api/deploy/backup.sh >> /var/log/kaj-backup.log 2>&1' | sudo tee /etc/cron.d/kaj-backup
```

The time is the server's own, usually UTC. Choose a quiet hour for the user. Files are kept for 14 days.

These backups are on the same disk as the database, so they don't help if the server is lost. Tell the user this, and offer to copy each file to a private S3 bucket, using an AWS key that can only add files to that bucket. Backups hold all of the company's data, so the bucket must block public access.

**Check:** the restore test shows 1 workspace and 1 person.

## 8. Hand over to the user

Tell the user:

1. The server is ready, and `API_DOMAIN` is the CloudFront origin.
2. CloudFront needs the secret. They read it in their own terminal with `grep ORIGIN_SECRET /opt/kaj/kaj-api/deploy/.env`, and enter it as the origin custom header `X-Origin-Secret`.
3. The CloudFront steps are in the `kaj-web` repository, in `deploy/CLOUDFRONT.md`.
4. They should keep a copy of `deploy/.env` in a password manager. A backup restores without it, but everyone would have to sign in again and make new Claude tokens.

When CloudFront works, run the final check:

- `curl -s https://KAJ_URL/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://KAJ_URL/api/v1/me` gives `401`, not `403`. A 403 means CloudFront isn't sending the right secret.
- The user can sign in at `KAJ_URL`, create a project, and connect Claude Code with the command on the Claude connection screen.

## Later

### Update Kaj

```sh
cd /opt/kaj/kaj-api/deploy
sudo ./backup.sh
git rev-parse HEAD          # note it, for going back
git pull --ff-only
docker compose build --pull
docker compose up -d
```

`setup` runs any new migrations before the new API starts. Kaj is away for some seconds. Repeat the checks in step 5. If the web app changed too, the user uploads it after this.

**To go back:** `git checkout THE_NOTED_COMMIT`, then build and start again. If the update had migrations, the older code may not fit the new database. Then restore the backup as well.

Get security fixes for Caddy and PostgreSQL monthly: `docker compose pull db caddy && docker compose up -d`. Never change PostgreSQL's main version (17) in `compose.yml`. It can't read the older files.

### Restore a backup

This replaces everything in the database. Ask the user first.

```sh
cd /opt/kaj/kaj-api/deploy
sudo ./backup.sh                      # what is there now, in case it is needed
docker compose stop caddy api
docker compose exec -T db psql -U postgres -d postgres \
  -c 'drop database kaj with (force)' \
  -c "create database kaj template template0 encoding 'UTF8' locale 'C'"
sudo cat /var/backups/kaj/FILE.dump | docker compose exec -T db pg_restore -U postgres -d kaj --exit-on-error
docker compose up -d
```

On a new server, do steps 1 to 5 first and then this. Step 5 creates the database users that the backup needs.

### When something is wrong

| What you see                                                     | Likely reason                                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `setup` failed with a password error                             | `.env` was replaced after the database was made. Put the old one back                 |
| `api` keeps restarting                                           | `docker compose logs api` names the setting. `KAJ_URL` must start with `https://`     |
| No certificate                                                   | The DNS record, or port 80 is closed. See `docker compose logs caddy`                 |
| 403 for everything through CloudFront, except the health address | The `X-Origin-Secret` header is missing or wrong in CloudFront                        |
| "This request did not come from Kaj" when signing in             | `KAJ_URL` isn't the address in the browser, or CloudFront doesn't pass on all headers |
| Sign-in works but the next page asks again                       | CloudFront doesn't pass on cookies for `/api/*`                                       |
| 502 or 504 from CloudFront                                       | The server is down, or the certificate for `API_DOMAIN` isn't valid                   |

After changing `deploy/.env`, run `docker compose up -d`. The logs hold no passwords, tokens or issue text, so they are safe to share with the user.
