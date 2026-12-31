# Deploy development

`dev-api.kaaj.space`, from the branch `dev`. Read [DEPLOY.md](DEPLOY.md) first: its rules apply here. This guide needs nothing from production: no `api.kaaj.space`, no `prod` folder and no new database.

## Ask the user first

- Whether they have the passwords of the database users `kaj_owner` and `kaj_app` on `kaj-db-server`. They type these in themselves at step 5. They are in `kaj-api/.env` on their own computer.
- Email sending (SMTP), if they have it. It can be added later.

## 1. Look before changing anything

`free -h`, `df -h`, `docker ps`, `sudo ss -tlnp`.

**Check:** `docker compose version` works, port 4100 is free, `kaj-db-server` is running, there is about 1 GB of free memory and 5 GB of free disk, and `dig +short A dev-api.kaaj.space` gives this server's address (`curl -4 -s https://ifconfig.me`). If the record is missing, the user adds it in Route 53, without an `AAAA` record.

## 2. Get the code

```sh
git clone --branch dev git@github.com:lennoxstark47/kaj-api.git /root/kaj-api
```

If the server can't read the repository, make a key with `ssh-keygen -t ed25519 -f ~/.ssh/kaj_deploy -N "" -C kaj-server`, and show the user `~/.ssh/kaj_deploy.pub`. They add it on GitHub under the repository's Settings, Deploy keys, **without** write access. Clone with `GIT_SSH_COMMAND="ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"` in front, then run `git -C /root/kaj-api config core.sshCommand "ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"`.

**Check:** `git -C /root/kaj-api branch --show-current` says `dev`.

## 3. nginx

Start it first, because it makes the networks that the APIs join.

```sh
cd /root/kaj-api/deploy
./make-env.sh nginx
cd nginx && docker compose up -d
```

The file also gets a secret for production, and nginx knows production's name. Both do nothing until production is set up.

**Check:** `docker compose ps` shows it running on `127.0.0.1:4100`, and `curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: dev-api.kaaj.space' http://127.0.0.1:4100/` gives `403`.

## 4. Apache and HTTPS

```sh
sudo apache2ctl -S > /tmp/apache-before.txt 2>&1
sudo cp /root/kaj-api/deploy/apache/dev-api.kaaj.space.conf /etc/apache2/sites-available/
apache2ctl -M | grep -E 'proxy_module|proxy_http_module'
sudo a2ensite dev-api.kaaj.space
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo certbot --apache --redirect -d dev-api.kaaj.space
sudo apache2ctl -S 2>&1 | diff /tmp/apache-before.txt -
```

If the two modules are missing, stop and tell the user: `sudo a2enmod proxy proxy_http` needs an Apache restart, which interrupts the other sites for a moment. certbot adds the HTTPS site and the redirect, and renews by itself.

Apache uses the first file in the alphabet for names it doesn't know. **The "default server" lines for ports 80 and 443 must be the same as before, never a Kaj site.** If one changed, run `sudo a2dissite dev-api.kaaj.space`, do the same for `dev-api.kaaj.space-le-ssl` if certbot made it, reload, and ask the user.

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' https://dev-api.kaaj.space/` gives `403` with a valid certificate, the default servers are unchanged, and the user's other sites still open.

## 5. The database and the API

**Don't create a database.** Development uses the container `kaj-db-server`, database `dev`, which has the users `kaj_owner` and `kaj_app` already. Save it first, because the next steps add tables to it. Then connect it to a network of its own, under the name `db`. This doesn't restart it or change its port.

```sh
sudo mkdir -p /var/backups/kaj && sudo chmod 700 /var/backups/kaj
docker exec kaj-db-server sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -w -U "${POSTGRES_USER:-postgres}" -Fc dev' | sudo tee /var/backups/kaj/dev-before-update.dump > /dev/null
sudo ls -l /var/backups/kaj/dev-before-update.dump     # must not be 0 bytes
docker network create kaj-dev-db
docker network connect --alias db kaj-dev-db kaj-db-server

cd /root/kaj-api/deploy
./make-env.sh dev
```

The **user** now fills in `DB_OWNER_PASSWORD` and `DB_APP_PASSWORD` in `/root/kaj-api/deploy/.env`, with an editor. Then:

```sh
docker compose config -q
docker compose build --pull
docker compose up -d
docker compose ps -a
```

For email, the user puts `SMTP_URL` and `MAIL_FROM` in `/root/kaj-api/deploy/.env` themselves, with an editor, and `SMTP_BACKUP_URL` for a second mail service. The file explains the format. Then run `docker compose up -d` again. `docker compose exec -T api node dist/cli.js mail check` signs in to each service without sending anything.

**Check, all of these:**

- `api` is healthy, and `setup` shows `Exited (0)`. There is no `db` container here.
- `docker compose logs setup` ends with "The database is up to date."
- `curl -s https://dev-api.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://dev-api.kaaj.space/api/v1/me` gives `403`. This proves the API is closed to everyone but CloudFront.

If `setup` fails:

- "password authentication failed": a password in `.env` is wrong, or has a special character without its % code.
- "no pg_hba.conf entry": the database only accepts certain addresses. Tell the user, and suggest allowing the network `kaj-dev-db`.

If `kaj-db-server` is ever made again, repeat the `docker network connect` line.

## 6. Someone to sign in as

```sh
docker exec kaj-db-server sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -w -U "${POSTGRES_USER:-postgres}" -d dev -Atc "select slug from workspaces"'
docker exec kaj-db-server sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -w -U "${POSTGRES_USER:-postgres}" -d dev -Atc "select count(*) from users where email like \$\$%@example.com\$\$"'
```

- **No workspace:** ask the user for a company name, a short name in small letters, a time zone, and the admin's name and email. The next command shows the admin's password once, so the **user** runs it in their own terminal, not you:

  ```sh
  cd /root/kaj-api/deploy
  docker compose run --rm setup node dist/cli.js workspace create \
    --slug example --name "Example Ltd" --time-zone Asia/Kolkata \
    --admin-email admin@example.com --admin-name "Their Name"
  ```

- **The second number isn't 0:** these are Kaj's sample people. If they were made with `npm run dev:local`, their password is in the README, and `dev.kaaj.space` will be open to the internet. Tell the user before they set up CloudFront.

## 7. Hand over to the user

1. The API is ready, and is the CloudFront origin `dev-api.kaaj.space`.
2. CloudFront needs the secret as the origin custom header `X-Origin-Secret`. They read it in their own terminal with `grep DEV /root/kaj-api/deploy/nginx/.env`.
3. The CloudFront steps are in the `kaj-web` repository, in `deploy/CLOUDFRONT.md`. The address is `dev.kaaj.space`.

When CloudFront works, run the final check:

- `curl -s https://dev.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://dev.kaaj.space/api/v1/me` gives `401`, not `403`. A 403 means CloudFront isn't sending the right secret.
- The user can sign in, create a project, and connect Claude Code with the command on the Claude connection screen.

## Update

Once the [pipeline](PIPELINE.md) is on, a push to `dev` does this by itself. By hand:

```sh
cd /root/kaj-api/deploy
docker exec kaj-db-server sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -w -U "${POSTGRES_USER:-postgres}" -Fc dev' | sudo tee "/var/backups/kaj/dev-$(date +%F-%H%M).dump" > /dev/null
git rev-parse HEAD          # note it, for going back
git pull --ff-only
docker compose build --pull
docker compose up -d
```

`setup` runs any new migrations before the new API starts. Kaj is away for some seconds. Repeat the checks. If the web app changed too, the user uploads it after this.

**To go back:** `git checkout THE_NOTED_COMMIT`, then build and start again. If the update had migrations, the older code may not fit the new database. Then restore the backup as well. Before the next update, run `git checkout dev`.
