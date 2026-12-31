#!/bin/sh
# Writes the settings, with new random secrets. Prints none of them, and never replaces a file.
#   ./make-env.sh prod           in the production copy
#   ./make-env.sh nginx          in the development copy. Production takes over the file later
#   ./make-env.sh dev            in the development copy
set -eu
cd "$(dirname "$0")"
umask 077
secret() { openssl rand -hex 32; }
usage() { echo "Usage: ./make-env.sh prod | nginx | dev" && exit 1; }

what=${1:-}
case $what in
  prod) url=https://www.kaaj.space ;;
  dev) url=https://dev.kaaj.space ;;
  nginx) ;;
  *) usage ;;
esac

file=.env
[ "$what" != nginx ] || file=nginx/.env
if [ -e "$file" ]; then
  echo "deploy/$file already exists, so nothing was changed."
  exit 1
fi

if [ "$what" = nginx ]; then
  cat > "$file.new" <<END
# Each CloudFront distribution sends its own secret in the X-Origin-Secret header.
KAJ_PROD_ORIGIN_SECRET=$(secret)
KAJ_DEV_ORIGIN_SECRET=$(secret)
END
  mv "$file.new" "$file"
  echo "Wrote deploy/$file. Only this user can read it."
  exit 0
fi

cat > "$file.new" <<END
# Which environment this copy of the repository runs. Don't change these.
KAJ_ENV=$what
COMPOSE_PROJECT_NAME=kaj-$what
COMPOSE_FILE=compose.yml:compose.$what.yml

# Address of the web app on CloudFront, as people type it. No slash at the end.
KAJ_URL=$url
KAJ_SECRET=$(secret)

# Email, for forgotten passwords and invitations. Leave both empty to go without: admins then
# copy invitation links, and nobody can reset a forgotten password.
# SMTP_URL='smtp://USER:PASSWORD@email-smtp.REGION.amazonaws.com:587'
# Replace special characters in the user name and password with their % codes.
SMTP_URL=
# A second mail service, for when the first one can't send. Workspace admins may put it first.
# SMTP_BACKUP_URL='smtp://LOGIN:SMTP-KEY@smtp-relay.brevo.com:587?requireTLS=true'
SMTP_BACKUP_URL=
MAIL_FROM=

# Pull requests from GitHub. All six or none. Steps: GITHUB-APP.md
GITHUB_APP_ID=
GITHUB_APP_SLUG=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITHUB_PRIVATE_KEY=
GITHUB_WEBHOOK_SECRET=

# Files on issues, in a private S3 bucket. All four or none. Steps: ATTACHMENTS.md
S3_BUCKET=
S3_REGION=
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
# CloudFront in front of the bucket. All three or none.
ATTACHMENTS_CDN_URL=
ATTACHMENTS_CDN_KEY_ID=
ATTACHMENTS_CDN_PRIVATE_KEY=
# Or on this server, without S3: /var/lib/kaj/files
ATTACHMENTS_DIR=

END
if [ "$what" = prod ]; then
  cat >> "$file.new" <<END
# Made once. The database keeps these passwords, so don't edit them here alone.
DB_NAME=kaj
DB_SUPERUSER_PASSWORD=$(secret)
DB_OWNER_PASSWORD=$(secret)
DB_APP_PASSWORD=$(secret)
END
else
  cat >> "$file.new" <<END
# The development database that already exists. Fill in the passwords of its users kaj_owner and
# kaj_app. Replace special characters with their % codes, and put quotes around: '...'
DB_NAME=dev
DB_OWNER_PASSWORD=
DB_APP_PASSWORD=
END
fi
mv "$file.new" "$file"
echo "Wrote deploy/$file. Only this user can read it."
[ "$what" != dev ] || echo "Next: fill in the two database passwords in it."
