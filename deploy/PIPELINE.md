# Pipeline

GitHub Actions checks every pull request, and every push to `dev` and `prod`. A push that passes is deployed: `dev` to `dev.kaaj.space`, `prod` to `www.kaaj.space`. Deploying is off until you turn it on for each environment.

`kaj-web` has its own pipeline, described in its `deploy/PIPELINE.md`.

## What happens

1. Types, lint, formatting, `openapi.json`, all tests, and a build of the Docker image. The two speed tests, for search and suggestions, only warn, because GitHub's machines vary in speed.
2. GitHub signs in to the server with a key that can only run [update.sh](update.sh) in that environment's folder, and gives it the commit that was tested.
3. `update.sh` saves the database, builds, starts, and waits until the API is healthy. `setup` runs new migrations.
4. GitHub checks the address from outside.

**If the new version doesn't start**, the earlier one is started again and the run fails. If the update changed the database, it is left as it is, because the older code may not fit. Then follow "To go back" in the environment's guide.

Backups made by updates are in `/var/backups/kaj/dev` and `/var/backups/kaj/prod`, for 14 days. Production's nightly backups are in `/var/backups/kaj` itself.

**When both repositories changed**, push `kaj-api` first and wait until it is green. Then push `kaj-web`.

**To release:** merge `dev` into `prod` and push. **To undo a release:** `git revert` the commit on `dev`, and release again.

Changes to `deploy/nginx`, `deploy/apache` and the `.env` files are never applied by the pipeline. The run warns about the first two.

## Set it up

Do development first. The environment must already work, set up with [DEPLOY-DEV.md](DEPLOY-DEV.md) or [DEPLOY-PROD.md](DEPLOY-PROD.md).

### 1. Bring `update.sh` to the server

Follow "Update" in the environment's guide once more, by hand.

**Check:** `ls -l /root/kaj-api/deploy/update.sh` shows the file.

### 2. Make the key

On your own computer. This is for development. Production gets a key of its own: write `github-kaj-prod` instead of `github-kaj-dev`, and `/opt/kaj/prod/deploy/update.sh` as the path.

```sh
ssh-keygen -t ed25519 -N "" -C github-kaj-dev -f ~/.ssh/github-kaj-dev
echo "command=\"/root/kaj-api/deploy/update.sh\",restrict $(cat ~/.ssh/github-kaj-dev.pub)"
```

The second command prints one line. On the server, add it to `/root/.ssh/authorized_keys`, because Kaj's folders belong to `root`. The part before `ssh-ed25519` is what limits the key. Without it, the key opens the whole server, so don't leave it out.

**Check:** `ssh -i ~/.ssh/github-kaj-dev -o IdentitiesOnly=yes root@dev-api.kaaj.space hello` answers "Give the full commit to update to." If it says "command not found" or opens a normal session, the line is wrong: remove it at once. If it says "Permission denied", check that `sudo sshd -T | grep permitrootlogin` on the server doesn't say `no`.

### 3. Fill in GitHub

In `kaj-api`: Settings, Secrets and variables, Actions.

| Kind     | Name                                | Value                                                                                                                                                                  |
| -------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secret   | `SERVER_KEY_DEV`, `SERVER_KEY_PROD` | The private key. Copy it with `pbcopy < ~/.ssh/github-kaj-dev`                                                                                                         |
| Variable | `SERVER_HOST`                       | `dev-api.kaaj.space`. Both environments are on this server                                                                                                             |
| Variable | `SERVER_USER`                       | `root`                                                                                                                                                                 |
| Variable | `SERVER_PORT`                       | Only if SSH isn't on port 22                                                                                                                                           |
| Variable | `SERVER_KNOWN_HOSTS`                | What this prints on the server: `echo "dev-api.kaaj.space $(cat /etc/ssh/ssh_host_ed25519_key.pub)"`. With another port, write the name as `[dev-api.kaaj.space]:PORT` |
| Variable | `DEPLOY_DEV`, `DEPLOY_PROD`         | `on`, when everything else is ready                                                                                                                                    |

When a key is in GitHub and works, delete it from your computer.

### 4. Try it

Actions, the latest run on `dev`, Re-run all jobs.

**Check:** the run is green, and its last lines on the server say "dev now runs" and the commit.

## When it fails

| The run says                                   | Do this                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| "Permission denied (publickey)"                | The key in GitHub or the line in `authorized_keys` is wrong                   |
| "Host key verification failed"                 | `SERVER_KNOWN_HOSTS` is wrong, or has another name or port than `SERVER_HOST` |
| "This copy is not on the branch"               | Someone went back by hand. When ready, `git checkout dev` on the server       |
| "Files were changed by hand"                   | Look with `git status` on the server. Kaj's code should only change in Git    |
| "Another update is running"                    | Wait, then run it again                                                       |
| Nothing under "Deploy dev": the job is skipped | `DEPLOY_DEV` isn't `on`                                                       |
