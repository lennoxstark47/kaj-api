# Deploy Kaj's servers: production and development

These instructions are for Claude Code running on the server, a Contabo VPS that also runs other projects. Work through the steps in order. Do each step's check before going on, and stop and tell the user if a check fails.

## What you are building

|                        | Production                                     | Development                                                        |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------------------------ |
| Web app, on CloudFront | `https://www.kaaj.space`                       | `https://dev.kaaj.space`                                           |
| API, on this server    | `api.kaaj.space`                               | `dev-api.kaaj.space`                                               |
| Branch                 | `prod`                                         | `dev`                                                              |
| Folder                 | `/opt/kaj/prod`                                | `/opt/kaj/dev`                                                     |
| Containers             | `kaj-prod`                                     | `kaj-dev`                                                          |
| Database               | A new one, which nothing outside Kaj can reach | The container that exists already, `kaj-db-server`, database `dev` |

```
CloudFront -> Apache (443, on the server) -> nginx in Docker (127.0.0.1:4100) -> prod-api -> its own database
                                                                              -> dev-api  -> kaj-db-server
```

Apache already has ports 80 and 443 for the other projects, so it only handles HTTPS here. nginx does the rest for both names. The web app is not on this server, so don't build or serve it here.

Only CloudFront may use the APIs. It proves itself with a secret header, a different one for each environment, and nginx answers 403 to everyone else. The one exception is `/api/v1/health`.

## Rules

- **Never show secrets.** Don't print, `cat` or paste any `.env` file. Don't run `docker compose config` without `-q`, or a full `docker inspect` or `docker exec ... env` on Kaj's containers, because they show them. When the user needs a value, give them the command to run in their own terminal.
- **Never delete data.** No `docker compose down -v`, `docker volume rm`, `docker system prune` or `docker volume prune`.
- **Other projects run here.** Don't stop, restart or change their containers, Apache sites, databases or firewall rules. Reload Apache, never restart it, and only after `sudo apache2ctl configtest` passes.
- **Don't publish other ports.** Kaj needs only `127.0.0.1:4100`.
- Production never uses `kaj-db-server`, and development never uses production's database.
- Don't change Kaj's code here. If the code has a fault, report it to the user.
- Ask before restoring a backup.

## Ask the user first

Ask for all of these in one message:

- Company name, a short name for addresses (such as `akc`), and time zone (such as `Asia/Kolkata`)
- The first admin's name and email
- Email sending (SMTP), if they have it. It can be added later
- Whether they have the passwords of the database users `kaj_owner` and `kaj_app` on `kaj-db-server`. They type these in themselves at step 7. They are in `kaj-api/.env` on their own computer

## 1. Look before changing anything

`free -h`, `df -h`, `docker ps`, `sudo ss -tlnp`, `sudo apache2ctl -S`.

**Check:** `docker compose version` works, port 4100 is free, `kaj-db-server` is running, and there is about 1.5 GB of free memory and 10 GB of free disk. Save the output of `sudo apache2ctl -S`; step 5 needs it.

## 2. DNS

In Route 53, the user adds an `A` record for `api.kaaj.space` and one for `dev-api.kaaj.space`, both with this server's public IPv4 address. They add no `AAAA` records.

**Check:** `dig +short A api.kaaj.space` and `dig +short A dev-api.kaaj.space` both give this server's address (`curl -4 -s https://ifconfig.me`).

## 3. Get the code, twice

The repository is `git@github.com:lennoxstark47/kaj-api.git`. If the server can't read it, make a key with `ssh-keygen -t ed25519 -f ~/.ssh/kaj_deploy -N "" -C kaj-server`, and show the user `~/.ssh/kaj_deploy.pub`. They add it on GitHub under the repository's Settings, Deploy keys, **without** write access. Then:

```sh
sudo mkdir -p /opt/kaj && sudo chown "$USER" /opt/kaj
export GIT_SSH_COMMAND="ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"
for name in prod dev; do
  git clone --branch $name git@github.com:lennoxstark47/kaj-api.git /opt/kaj/$name
  git -C /opt/kaj/$name config core.sshCommand "$GIT_SSH_COMMAND"
done
```

**Check:** `git -C /opt/kaj/prod branch --show-current` says `prod`, the same for `dev`, and both have `deploy/nginx/compose.yml`.

## 4. nginx

Start it first, because it makes the networks that the APIs join.

```sh
cd /opt/kaj/prod/deploy
./make-env.sh nginx
cd nginx && docker compose up -d
```

**Check:** `docker compose ps` shows it running on `127.0.0.1:4100`, and `curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: api.kaaj.space' http://127.0.0.1:4100/` gives `403`.

## 5. Apache and HTTPS

```sh
sudo cp /opt/kaj/prod/deploy/apache/*.kaaj.space.conf /etc/apache2/sites-available/
apache2ctl -M | grep -E 'proxy_module|proxy_http_module'
sudo a2ensite api.kaaj.space dev-api.kaaj.space
sudo apache2ctl configtest && sudo systemctl reload apache2
```

If the two modules are missing, tell the user: `sudo a2enmod proxy proxy_http` needs an Apache restart, which interrupts the other sites for a moment.

Compare `sudo apache2ctl -S` with the output from step 1. **The "default server" lines for ports 80 and 443 must not have become a Kaj site.** Apache uses the first file in the alphabet for names it doesn't know. If it changed, run `sudo a2dissite api.kaaj.space dev-api.kaaj.space`, reload, and ask the user.

Then get the certificates, one at a time. certbot adds the HTTPS site and the redirect, and renews by itself:

```sh
sudo certbot --apache --redirect -d api.kaaj.space
sudo certbot --apache --redirect -d dev-api.kaaj.space
```

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' https://api.kaaj.space/` and the same for `dev-api.kaaj.space` give `403`, with valid certificates. The default servers are still the same as in step 1. The user's other sites still open.

## 6. Production

```sh
cd /opt/kaj/prod/deploy
./make-env.sh prod
docker compose config -q
docker compose build --pull
docker compose up -d
docker compose ps -a
```

For email, the user puts `SMTP_URL` and `MAIL_FROM` in `/opt/kaj/prod/deploy/.env` themselves, with an editor. The file explains the format. Then run `docker compose up -d` again.

**Check, all of these:**

- `db` and `api` are healthy, and `setup` shows `Exited (0)`.
- `docker compose logs setup` ends with "The database is up to date."
- `curl -s https://api.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://api.kaaj.space/api/v1/me` gives `403`. This proves the API is closed to everyone but CloudFront.

### Create the workspace

This shows the admin's password once, so the **user** runs it in their own terminal, not you. Fill in their answers and give them the command:

```sh
cd /opt/kaj/prod/deploy
docker compose run --rm setup node dist/cli.js workspace create \
  --slug example --name "Example Ltd" --time-zone Asia/Kolkata \
  --admin-email admin@example.com --admin-name "Their Name"
```

**Check:** the user confirms it said "Created", and that they saved the password.

### Backups

```sh
sudo /opt/kaj/prod/deploy/backup.sh
sudo /opt/kaj/prod/deploy/test-restore.sh /var/backups/kaj/THE_NEW_FILE.dump
echo '30 20 * * * root /opt/kaj/prod/deploy/backup.sh >> /var/log/kaj-backup.log 2>&1' | sudo tee /etc/cron.d/kaj-backup
```

The second command restores the file into a separate temporary database and counts the rows. It doesn't touch Kaj's own. The third makes it nightly, in the server's own time zone. Choose a quiet hour for the user. Files are kept for 14 days.

These files are on the same disk as the database, so they don't help if the server is lost. Tell the user this, and offer to copy each one to a private S3 bucket, using an AWS key that can only add files to that bucket.

**Check:** the restore test shows 1 workspace and 1 person.

## 7. Development

The database exists already, with the users `kaj_owner` and `kaj_app`. Save it first, because the next steps add tables to it. Then connect it to a network of its own, under the name `db`. This doesn't restart it or change its port.

```sh
sudo mkdir -p /var/backups/kaj && sudo chmod 700 /var/backups/kaj
docker exec kaj-db-server sh -c 'pg_dump -U "${POSTGRES_USER:-postgres}" -Fc dev' | sudo tee /var/backups/kaj/dev-before-update.dump > /dev/null
sudo ls -l /var/backups/kaj/dev-before-update.dump     # must not be 0 bytes
docker network create kaj-dev-db
docker network connect --alias db kaj-dev-db kaj-db-server

cd /opt/kaj/dev/deploy
./make-env.sh dev
```

The **user** now fills in `DB_OWNER_PASSWORD` and `DB_APP_PASSWORD` in `/opt/kaj/dev/deploy/.env`, with an editor. Then:

```sh
docker compose config -q
docker compose build --pull
docker compose up -d
docker compose ps -a
```

**Check:** the same four as for production, with `dev-api.kaaj.space`. There is no `db` container here.

- If `setup` fails with "password authentication failed", a password in `.env` is wrong or has a special character without its % code.
- If it fails with "no pg_hba.conf entry", the database only accepts certain addresses. Tell the user, and suggest allowing the network `kaj-dev-db`.
- If `kaj-db-server` is ever made again, repeat the `docker network connect` line.

The development database may hold Kaj's sample people, whose password is written in the README. `dev.kaaj.space` is open to the internet, so ask the user whether `priya@example.com` is in there. If so, those passwords must be changed before CloudFront is set up.

## 8. Hand over to the user

Tell the user:

1. Both APIs are ready, and are the CloudFront origins `api.kaaj.space` and `dev-api.kaaj.space`.
2. Each CloudFront distribution needs its own secret, as the origin custom header `X-Origin-Secret`. They read both in their own terminal with `cat /opt/kaj/prod/deploy/nginx/.env`.
3. The CloudFront steps are in the `kaj-web` repository, in `deploy/CLOUDFRONT.md`.
4. They should keep a copy of `/opt/kaj/prod/deploy/.env` in a password manager. A backup restores without it, but everyone would have to sign in again and make new Claude tokens.

When CloudFront works, run the final check for `www.kaaj.space` and `dev.kaaj.space`:

- `curl -s https://www.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://www.kaaj.space/api/v1/me` gives `401`, not `403`. A 403 means CloudFront isn't sending the right secret.
- The user can sign in, create a project, and connect Claude Code with the command on the Claude connection screen.

## Later

### Update

Development first. When it works there, the user merges `dev` into `prod` on their own computer, and then you update production.

```sh
cd /opt/kaj/dev/deploy            # or /opt/kaj/prod/deploy
sudo ./backup.sh                  # production only
git rev-parse HEAD                # note it, for going back
git pull --ff-only
docker compose build --pull
docker compose up -d
```

`setup` runs any new migrations before the new API starts. Kaj is away for some seconds. Repeat the checks. If `deploy/nginx` changed in production, also run `docker compose up -d --force-recreate` in that folder. If the web app changed too, the user uploads it after this.

**To go back:** `git checkout THE_NOTED_COMMIT`, then build and start again. If the update had migrations, the older code may not fit the new database. Then restore the backup as well. Before the next update, run `git checkout prod` (or `dev`).

Get security fixes monthly: `docker compose pull db && docker compose up -d` in production, and `docker compose pull && docker compose up -d` in the nginx folder. Never change PostgreSQL's main version (17) in `compose.prod.yml`. It can't read the older files.

### Restore a production backup

This replaces everything in production's database. Ask the user first.

```sh
cd /opt/kaj/prod/deploy
sudo ./backup.sh                      # what is there now, in case it is needed
docker compose stop api
docker compose exec -T db psql -U postgres -d postgres \
  -c 'drop database kaj with (force)' \
  -c "create database kaj template template0 encoding 'UTF8' locale 'C'"
sudo cat /var/backups/kaj/FILE.dump | docker compose exec -T db pg_restore -U postgres -d kaj --exit-on-error
docker compose up -d
```

On a new server, do the steps above first and then this. Step 6 creates the database users that the backup needs.

### When something is wrong

| What you see                                                     | Likely reason                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "network kaj-prod-web not found"                                 | nginx has not been started. Do step 4                                                                                                                        |
| "network kaj-dev-db not found"                                   | Do the `docker network` lines in step 7                                                                                                                      |
| Production's `setup` fails with a password error                 | `.env` was replaced after the database was made. Put the old one back                                                                                        |
| `api` keeps restarting                                           | `docker compose logs api` names the setting                                                                                                                  |
| 502                                                              | The API is down. If it is running, check it is on the `web` network: `docker network inspect kaj-prod-web --format '{{range .Containers}}{{.Name}} {{end}}'` |
| 503                                                              | Apache can't reach nginx. Check that the nginx container is running                                                                                          |
| 403 for everything through CloudFront, except the health address | The `X-Origin-Secret` header is missing or wrong, or belongs to the other environment                                                                        |
| "This request did not come from Kaj" when signing in             | `KAJ_URL` in `.env` isn't the address in the browser, or CloudFront doesn't pass on all headers                                                              |
| Sign-in works but the next page asks again                       | CloudFront doesn't pass on cookies for `/api/*`                                                                                                              |

After changing an `.env` file, run `docker compose up -d` in its folder. The logs hold no passwords, tokens or issue text, so they are safe to share with the user.
