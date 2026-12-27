#!/bin/sh
# Saves the whole database to one file, checks the file can be read, and removes old ones.
# For production. Usage: ./backup.sh        Settings: BACKUP_DIR (/var/backups/kaj), KEEP_DAYS (14)
set -eu
umask 077
cd "$(dirname "$0")"
dir=${BACKUP_DIR:-/var/backups/kaj}
keep=${KEEP_DAYS:-14}
mkdir -p "$dir"
file="$dir/kaj-$(date -u +%Y%m%d-%H%M%S).dump"
trap 'rm -f "$file.part"' EXIT

# Drafts of projects hold sentences from people's documents, which Kaj promises to delete after 7 days.
docker compose exec -T db pg_dump -U postgres -d kaj -Fc --exclude-table-data=project_drafts > "$file.part"
docker compose exec -T db pg_restore --list < "$file.part" > /dev/null
mv "$file.part" "$file"
# Only after a good backup, so a run of failures never removes the last good one.
find "$dir" -name 'kaj-*.dump' -type f -mtime "+$keep" -delete
echo "Saved $file"
