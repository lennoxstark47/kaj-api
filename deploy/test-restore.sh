#!/bin/sh
# Proves a backup works: restores it into a separate, temporary database and counts what is there.
# Never touches Kaj's own database. Usage: ./test-restore.sh /var/backups/kaj/FILE.dump
set -eu
file=${1:?"Usage: ./test-restore.sh FILE.dump"}
[ -r "$file" ] || { echo "Can't read $file" && exit 1; }
name=kaj-restore-test-$$
trap 'docker rm -f -v "$name" > /dev/null 2>&1 || true' EXIT

docker run -d --name "$name" --network none -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_DB=kaj -e POSTGRES_INITDB_ARGS='--encoding=UTF8 --locale=C' \
  postgres:17-bookworm > /dev/null
tries=0
until docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres -d kaj; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The temporary database did not start" && exit 1; }
  sleep 1
done
docker exec "$name" psql -q -U postgres -d kaj -c 'create role kaj_owner; create role kaj_app;'
docker exec -i "$name" pg_restore -U postgres -d kaj --exit-on-error < "$file"
echo "Restored. Rows in the copy:"
docker exec "$name" psql -U postgres -d kaj -c "
  select (select count(*) from workspaces) as workspaces, (select count(*) from users) as people,
         (select count(*) from projects) as projects, (select count(*) from issues) as issues,
         (select count(*) from time_entries) as time_entries"
