#!/bin/sh
# Updates this copy of Kaj to one commit of its branch: saves the database, builds, starts, and
# waits until the API is healthy. GitHub Actions runs it over SSH. See PIPELINE.md.
#   ./update.sh COMMIT        the full 40 letters and numbers
set -eu
export LC_ALL=C

say() { echo "==> $*"; }
# GitHub shows lines like these on the page of the run.
warn() { echo "::warning::$*"; }
fail() { echo "::error::$*" && exit 1; }

save_database() {
  if [ "$env" = prod ]; then
    BACKUP_DIR="$backups" ./backup.sh
    return
  fi
  # Development uses a container that other tools made, so backup.sh doesn't fit it. Like there, drafts
  # of projects are left out.
  (
    umask 077
    mkdir -p "$backups"
    file="$backups/kaj-$(date -u +%Y%m%d-%H%M%S).dump"
    trap 'rm -f "$file.part"' EXIT
    docker exec kaj-db-server sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -w -U "${POSTGRES_USER:-postgres}" -Fc --exclude-table-data=project_drafts dev' > "$file.part"
    docker exec -i kaj-db-server pg_restore --list < "$file.part" > /dev/null
    mv "$file.part" "$file"
    find "$backups" -name 'kaj-*.dump' -type f -mtime +14 -delete
    echo "Saved $file"
  )
}

wait_until_healthy() {
  tries=0
  while [ "$tries" -lt 40 ]; do
    id=$(docker compose ps -q api) || return 1
    [ -n "$id" ] || return 1
    case $(docker inspect -f '{{.State.Health.Status}}' "$id") in
      healthy) return 0 ;;
      unhealthy) return 1 ;;
    esac
    tries=$((tries + 1))
    sleep 3
  done
  return 1
}

go_back() {
  docker compose logs --no-color --tail 40 setup api || true
  if [ -n "$migrations" ]; then
    fail "The new version did not start. It changes the database, so it was not undone by itself. A backup is in $backups. See 'To go back' in the deployment guide."
  fi
  [ -n "$old_image" ] || fail "The new version did not start, and there is no earlier one to go back to."
  say "The new version did not start. Going back to $before"
  git reset -q --keep "$before"
  docker tag "$old_image" "$image"
  if docker compose up -d --no-build && wait_until_healthy; then
    fail "The new version did not start. The earlier one is running again."
  fi
  fail "The new version did not start, and neither did the earlier one. Kaj is down."
}

# All in a function, because the update replaces this file while it runs.
main() {
  cd "$(dirname "$0")"
  # Over SSH the key can only run this file, and the commit arrives in this variable.
  target=${1:-${SSH_ORIGINAL_COMMAND:-}}
  case $target in *[!0-9a-f]* | '') fail "Give the full commit to update to." ;; esac
  [ "${#target}" -eq 40 ] || fail "Give the full commit to update to."

  [ -f .env ] || fail "There is no deploy/.env here. Follow the deployment guide first."
  env=$(sed -n 's/^KAJ_ENV=//p' .env)
  case $env in prod | dev) ;; *) fail "KAJ_ENV in deploy/.env must be prod or dev." ;; esac
  root=$(git rev-parse --show-toplevel)
  backups=${KAJ_UPDATE_BACKUPS:-/var/backups/kaj/$env}
  image=kaj-api:$env

  exec 9> "$root/.git/kaj-update.lock"
  flock -n 9 || fail "Another update is running."

  [ "$(git symbolic-ref --short -q HEAD)" = "$env" ] ||
    fail "This copy is not on the branch $env. If someone went back by hand, run: git checkout $env"
  [ -z "$(git status --porcelain --untracked-files=no)" ] ||
    fail "Files were changed by hand in $root. Look at them with: git status"

  git fetch -q origin "+refs/heads/$env:refs/remotes/origin/$env"
  before=$(git rev-parse HEAD)
  git merge-base --is-ancestor "$target" "origin/$env" 2> /dev/null ||
    fail "$target is not in the branch $env."
  if [ "$target" != "$before" ] && git merge-base --is-ancestor "$target" "$before"; then
    warn "A newer version is here already, so nothing was changed."
    return 0
  fi
  git merge-base --is-ancestor "$before" "$target" ||
    fail "This copy has commits that GitHub does not. Look at them with: git log origin/$env..HEAD"

  migrations=$(git -C "$root" diff --name-only "$before" "$target" -- src/db/migrations)
  front=$(git -C "$root" diff --name-only "$before" "$target" -- deploy/nginx deploy/apache)
  old_image=$(docker image inspect -f '{{.Id}}' "$image" 2> /dev/null || true)

  say "Saving the database"
  save_database

  say "Building $target for $env"
  git merge -q --ff-only "$target"
  if ! docker compose build --pull; then
    git reset -q --keep "$before"
    [ -z "$old_image" ] || docker tag "$old_image" "$image"
    fail "The build failed. The version that was running was not touched."
  fi

  say "Starting"
  docker compose up -d || go_back
  wait_until_healthy || go_back

  # Every update leaves an image behind, and the disk is shared with other projects.
  if [ -n "$old_image" ] && [ "$old_image" != "$(docker image inspect -f '{{.Id}}' "$image")" ]; then
    docker image rm "$old_image" > /dev/null 2>&1 || true
  fi
  [ -z "$front" ] ||
    warn "deploy/nginx or deploy/apache changed. Those are not updated by themselves, because both environments share them. See the deployment guide."
  say "$env now runs $target"
}

main "$@"
exit
