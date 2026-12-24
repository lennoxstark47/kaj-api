#!/bin/sh
# Writes deploy/.env with new random secrets. Prints none of them, and never replaces a file.
set -eu
cd "$(dirname "$0")"

if [ -e .env ]; then
  echo "deploy/.env already exists, so nothing was changed. Its passwords belong to the database."
  exit 1
fi
if [ $# -ne 3 ]; then
  echo "Usage: ./make-env.sh WEB_ADDRESS SERVER_DOMAIN EMAIL"
  echo "Such as: ./make-env.sh https://kaj.example.com kaj-api.example.com admin@example.com"
  exit 1
fi
case $1 in
  https://*/*) echo "Give the web address without a path or a slash at the end." && exit 1 ;;
  https://?*) ;;
  *) echo "The web address must start with https://" && exit 1 ;;
esac
case $2 in
  */* | *:*) echo "Give the server's domain name alone, without https://" && exit 1 ;;
esac

umask 077
secret() { openssl rand -hex 32; }
cat > .env.new <<END
# Address of the web app on CloudFront, as people type it. No slash at the end.
KAJ_URL=$1
# Domain name of this server. CloudFront sends /api and /mcp here.
API_DOMAIN=$2
# Let's Encrypt writes here if the certificate has a problem.
ACME_EMAIL=$3

# Email, for forgotten passwords and invitations. Leave both empty to go without: admins then
# copy invitation links, and nobody can reset a forgotten password.
# SMTP_URL='smtp://USER:PASSWORD@email-smtp.REGION.amazonaws.com:587'
# Replace special characters in the user name and password with their % codes.
SMTP_URL=
MAIL_FROM=

# CloudFront must send this in the X-Origin-Secret header.
ORIGIN_SECRET=$(secret)

# Made once. The database keeps these passwords, so don't edit them here alone.
KAJ_SECRET=$(secret)
DB_SUPERUSER_PASSWORD=$(secret)
DB_OWNER_PASSWORD=$(secret)
DB_APP_PASSWORD=$(secret)
END
mv .env.new .env
echo "Wrote deploy/.env. Only this user can read it."
