# Deploy production

`api.kaaj.space`, from the branch `prod`. Read [DEPLOY.md](DEPLOY.md) first: its rules apply here. Set up development first, with [DEPLOY-DEV.md](DEPLOY-DEV.md).

## Ask the user first

- Company name, a short name for addresses in small letters (such as `kaaj`), and time zone (such as `Asia/Kolkata`)
- The first admin's name and email
- Email sending (SMTP). It can be added later, but before other people are invited: without it nobody can reset a forgotten password
- Whether they merged `dev` into `prod` and pushed it, in both repositories. An older `prod` lacks files that this guide needs

## 1. Look before changing anything

`free -h`, `df -h`, `docker ps`, `sudo ss -tlnp`.

**Check:** nginx for Kaj is running (`docker ps --filter name=kaj-nginx`), there is about 1.5 GB of free memory and 10 GB of free disk, and `dig +short A api.kaaj.space` gives this server's address (`curl -4 -s https://ifconfig.me`). If the record is missing, the user adds it in Route 53, without an `AAAA` record.

## 2. Get the code

```sh
sudo mkdir -p /opt/kaj && sudo chown "$USER" /opt/kaj
git clone --branch prod git@github.com:lennoxstark47/kaj-api.git /opt/kaj/prod
```

If the server can't read the repository, make a key with `ssh-keygen -t ed25519 -f ~/.ssh/kaj_deploy -N "" -C kaj-server`, and show the user `~/.ssh/kaj_deploy.pub`. They add it on GitHub under the repository's Settings, Deploy keys, **without** write access. Clone with `GIT_SSH_COMMAND="ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"` in front, then run `git -C /opt/kaj/prod config core.sshCommand "ssh -i ~/.ssh/kaj_deploy -o IdentitiesOnly=yes"`.

**Check:** `git -C /opt/kaj/prod branch --show-current` says `prod`, and `ls /opt/kaj/prod/deploy/update.sh /opt/kaj/prod/deploy/apache/kaj-api.kaaj.space.conf` shows both files. If one is missing, stop: the user has to merge `dev` into `prod` first.

## 3. nginx

It runs from the development copy. Move it to this one, with the same secrets, so that work on development can't change production. Both APIs are away for a few seconds.

```sh
cp -p /root/kaj-api/deploy/nginx/.env /opt/kaj/prod/deploy/nginx/.env
cd /opt/kaj/prod/deploy/nginx
docker compose up -d --force-recreate
```

If there is no development on this server, run `./make-env.sh nginx` in `/opt/kaj/prod/deploy` instead of the first line.

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: api.kaaj.space' http://127.0.0.1:4100/` gives `403`, and `https://dev-api.kaaj.space/api/v1/health` still gives `{"ok":true}`.

If the check fails, start nginx from development again: `cd /root/kaj-api/deploy/nginx && docker compose up -d --force-recreate`. If it passes, put development's file aside, and from now on run nginx only from here:

```sh
mv /root/kaj-api/deploy/nginx/.env /root/kaj-api/deploy/nginx/.env.moved-to-prod
```

## 4. The database and the API

```sh
cd /opt/kaj/prod/deploy
./make-env.sh prod
docker compose config -q
docker compose build --pull
docker compose up -d
docker compose ps -a
```

For email, the user puts `SMTP_URL` and `MAIL_FROM` in `/opt/kaj/prod/deploy/.env` themselves, with an editor, and `SMTP_BACKUP_URL` for a second mail service. The file explains the format. Then run `docker compose up -d` again. `docker compose exec -T api node dist/cli.js mail check` signs in to each service without sending anything.

**Check:** `db` and `api` are healthy, `setup` shows `Exited (0)`, and `docker compose logs setup` ends with "The database is up to date."

## 5. Apache and HTTPS

The file starts with `kaj-` so that it doesn't come first in the alphabet and become the server's default site.

```sh
sudo apache2ctl -S > /tmp/apache-before.txt 2>&1
sudo cp /opt/kaj/prod/deploy/apache/kaj-api.kaaj.space.conf /etc/apache2/sites-available/
apache2ctl -M | grep -E 'proxy_module|proxy_http_module'
sudo a2ensite kaj-api.kaaj.space
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo certbot --apache --redirect -d api.kaaj.space
sudo apache2ctl -S 2>&1 | diff /tmp/apache-before.txt -
```

If the two modules are missing, stop and tell the user: `sudo a2enmod proxy proxy_http` needs an Apache restart, which interrupts the other sites for a moment. certbot adds the HTTPS site and the redirect, and renews by itself.

Apache uses the first file in the alphabet for names it doesn't know. **The "default server" lines for ports 80 and 443 must be the same as before, never a Kaj site.** If one changed, run `sudo a2dissite kaj-api.kaaj.space`, do the same for `kaj-api.kaaj.space-le-ssl` if certbot made it, reload, and ask the user.

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' https://api.kaaj.space/` gives `403` with a valid certificate, the default servers are unchanged, and the user's other sites still open.

Also check:

- `curl -s https://api.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://api.kaaj.space/api/v1/me` gives `403`. This proves the API is closed to everyone but CloudFront.

## 6. Create the workspace

This shows the admin's password once, so the **user** runs it in their own terminal, not you. Fill in their answers and give them the command:

```sh
cd /opt/kaj/prod/deploy
docker compose run --rm setup node dist/cli.js workspace create \
  --slug example --name "Example Ltd" --time-zone Asia/Kolkata \
  --admin-email admin@example.com --admin-name "Their Name"
```

**Check:** the user confirms it said "Created", and that they saved the password.

## 7. Backups

```sh
sudo /opt/kaj/prod/deploy/backup.sh
sudo /opt/kaj/prod/deploy/test-restore.sh /var/backups/kaj/THE_NEW_FILE.dump
echo '30 20 * * * root /opt/kaj/prod/deploy/backup.sh >> /var/log/kaj-backup.log 2>&1' | sudo tee /etc/cron.d/kaj-backup
```

The second command restores the file into a separate temporary database and counts the rows. It doesn't touch Kaj's own. The third makes it nightly, in the server's own time zone. Choose a quiet hour for the user. Files are kept for 14 days.

These files are on the same disk as the database, so they don't help if the server is lost. Tell the user this, and offer to copy each one to a private S3 bucket, using an AWS key that can only add files to that bucket.

**Check:** the restore test shows 1 workspace and 1 person.

## 8. Hand over to the user

1. The API is ready, and is the CloudFront origin `api.kaaj.space`.
2. CloudFront needs the secret as the origin custom header `X-Origin-Secret`. They read it in their own terminal with `grep PROD /opt/kaj/prod/deploy/nginx/.env`.
3. The CloudFront steps are in the `kaj-web` repository, in `deploy/CLOUDFRONT.md`. The address is `www.kaaj.space`.
4. They should keep a copy of `/opt/kaj/prod/deploy/.env` in a password manager. A backup restores without it, but everyone would have to sign in again and make new Claude tokens.

When CloudFront works, run the final check:

- `curl -s https://www.kaaj.space/api/v1/health` gives `{"ok":true}`.
- `curl -s -o /dev/null -w '%{http_code}\n' https://www.kaaj.space/api/v1/me` gives `401`, not `403`. A 403 means CloudFront isn't sending the right secret.
- The user can sign in, create a project, and connect Claude Code with the command on the Claude connection screen.
- An invitation and a password reset arrive by email, before other people are invited.

Then the user can turn on the [pipeline](PIPELINE.md) for production.

## Update

Once the [pipeline](PIPELINE.md) is on, a push to `prod` does this by itself, except for nginx and the monthly fixes. By hand:

Development first. When it works there, the user merges `dev` into `prod` on their own computer, and then you update production.

```sh
cd /opt/kaj/prod/deploy
sudo ./backup.sh
git rev-parse HEAD          # note it, for going back
git pull --ff-only
docker compose build --pull
docker compose up -d
```

`setup` runs any new migrations before the new API starts. Kaj is away for some seconds. Repeat the checks. If `deploy/nginx` changed, also run `docker compose up -d --force-recreate` in that folder, after `rm -f compose.override.yml`. If the web app changed too, the user uploads it after this.

### When development needs a change of nginx first

nginx runs from this folder, for both environments. Never copy a newer file over the one here: `update.sh` stops when a tracked file was changed by hand, and production couldn't be updated any more. Give nginx a copy beside it instead. Both APIs are away for a few seconds, production too.

First wait until the pipeline has updated development. Then:

```sh
mkdir -p /opt/kaj/nginx-templates
cp /root/kaj-api/deploy/nginx/templates/kaj.conf.template /opt/kaj/nginx-templates/
cd /opt/kaj/prod/deploy/nginx
cat > compose.override.yml <<'END'
# Until production has the same file. See "When development needs a change of nginx first".
services:
  nginx:
    volumes: ['/opt/kaj/nginx-templates:/etc/nginx/templates:ro']
END
docker compose run --rm --no-deps nginx nginx -t
```

**Check:** the last line says `test is successful`. Nothing has changed yet. If it fails, run `rm compose.override.yml` and stop. Otherwise:

```sh
docker compose up -d --force-recreate
```

**Check:** both `https://api.kaaj.space/api/v1/health` and `https://dev-api.kaaj.space/api/v1/health` give `{"ok":true}`, and without the secret header an API still answers `403`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: api.kaaj.space' http://127.0.0.1:4100/
```

**To go back:** `rm compose.override.yml && docker compose up -d --force-recreate`.

**After the next release to production,** do the same. Its own file is the new one by then, and the copy would only get old.

**For phase 15** there is one more check. It sends 6 MB as a document, without signing in. `401` is right: the request reached Kaj. `413` means that nginx still refuses it.

```sh
head -c 6000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' --data-binary @- \
  -H 'Host: dev-api.kaaj.space' -H 'x-kaj-request: 1' -H 'Content-Type: application/octet-stream' \
  -H "X-Origin-Secret: $(sed -n 's/^KAJ_DEV_ORIGIN_SECRET=//p' .env)" \
  http://127.0.0.1:4100/api/v1/w/kaaj/project-drafts/files
```

**To go back:** `git checkout THE_NOTED_COMMIT`, then build and start again. If the update had migrations, the older code may not fit the new database. Then restore the backup as well. Before the next update, run `git checkout prod`.

Get security fixes monthly: `docker compose pull db && docker compose up -d` here, and `docker compose pull && docker compose up -d` in the nginx folder. Never change PostgreSQL's main version (17) in `compose.prod.yml`. It can't read the older files.

## Restore a backup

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

On a new server, do the steps above first and then this. Step 4 creates the database users that the backup needs.
