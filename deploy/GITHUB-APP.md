# Register the GitHub App

Kaj reads pull requests through a GitHub App. Each environment needs its own, because an app has one webhook address. This takes about ten minutes, and only someone who can manage the GitHub account can do it.

Without an app, Kaj works as before and never contacts GitHub.

|                 | Development                                  | Production                                   |
| --------------- | -------------------------------------------- | -------------------------------------------- |
| Name (examples) | `Kaj development`                            | `Kaj`                                        |
| Homepage URL    | `https://dev.kaaj.space`                     | `https://www.kaaj.space`                     |
| Callback URL    | `https://dev.kaaj.space/github/callback`     | `https://www.kaaj.space/github/callback`     |
| Setup URL       | `https://dev.kaaj.space/github/installed`    | `https://www.kaaj.space/github/installed`    |
| Webhook URL     | `https://dev.kaaj.space/api/webhooks/github` | `https://www.kaaj.space/api/webhooks/github` |
| Installed on    | Only on this account                         | Any account                                  |

"Only on this account" means that nobody can connect a repository of another account, such as a customer's. On "Any account", someone who may not install apps there can ask an owner, and then finish in Kaj with **Finish connecting**.

On your own servers, use the address in `KAJ_URL` in place of `https://www.kaaj.space`, and "Only on this account" if one GitHub account owns all your repositories.

## 1. Make a webhook secret

In your own terminal:

```
openssl rand -hex 32
```

Keep it for steps 2 and 4. Don't send it in a chat or an email.

## 2. Fill in the form

On GitHub, sign in to the account that owns the repositories. Open your picture, **Settings**, **Developer settings**, **GitHub Apps**, **New GitHub App**. For an organisation, start from **Your organizations**, **Settings**.

| Field                                                  | Value                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| GitHub App name                                        | From the table. It must be unused on all of GitHub, at most 34 characters |
| Homepage URL, Callback URL                             | From the table                                                            |
| Expire user authorization tokens                       | Leave on                                                                  |
| Request user authorization (OAuth) during installation | **Leave off.** It would remove the Setup URL                              |
| Enable Device Flow                                     | Leave off                                                                 |
| Setup URL                                              | From the table                                                            |
| Redirect on update                                     | On                                                                        |
| Webhook, Active                                        | On                                                                        |
| Webhook URL                                            | From the table                                                            |
| Webhook secret                                         | The one from step 1                                                       |
| SSL verification                                       | Leave on                                                                  |

**Repository permissions.** Set these two and nothing else. GitHub adds Metadata by itself.

- Checks: **Read-only**
- Pull requests: **Read-only**

Leave **Contents** at "No access". Kaj doesn't read code.

**Subscribe to events:** Check run, Check suite, Pull request, Pull request review.

**Where can this GitHub App be installed?** From the table. Then choose **Create GitHub App**.

GitHub sends a first test message at once. It fails until Kaj has its settings, which does no harm.

## 3. Collect the values

On the app's page:

- **App ID** and **Client ID** are near the top.
- The **slug** is the last part of the app's public address, `https://github.com/apps/`**`kaj-development`**.
- Under **Client secrets**, make a new one. GitHub shows it once.
- Under the app's **private keys**, make a new one. A `.pem` file is downloaded, once.

## 4. Give them to Kaj

They go in `.env` in the `deploy` folder on the server: `/root/kaj-api/deploy/.env` for development, `/opt/kaj/prod/deploy/.env` for production. Edit that file yourself. Git ignores it, so there is nothing to pull first, and updates never change it.

The private key has several lines, and a setting has one. This turns it into one line. Run it where the file is:

```
base64 < the-downloaded-file.pem | tr -d '\n'; echo
```

```
GITHUB_APP_ID=
GITHUB_APP_SLUG=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITHUB_PRIVATE_KEY=
GITHUB_WEBHOOK_SECRET=
```

Then check them, in the same folder. This shows no secrets:

```
grep -cE '^GITHUB_(APP_ID=[0-9]+|APP_SLUG=[a-z0-9-]+|CLIENT_ID=.+|CLIENT_SECRET=.+|PRIVATE_KEY=.+|WEBHOOK_SECRET=.{20,})$' .env
sed -n 's/^GITHUB_PRIVATE_KEY=//p' .env | base64 -d | openssl pkey -noout && echo "key ok"
```

It must say `6` and `key ok`. Values need no quotes.

Fill in all six or none. If one is missing, Kaj doesn't start, and says which. The version of Kaj on the server must already know these settings, or they do nothing yet. Then run `docker compose up -d` in that folder, and delete the `.pem` file from your computer.

## If a value gets out

Make a new one on the app's page, put it in `.env`, run `docker compose up -d`, then delete the old one on GitHub. Until then, someone with the private key could read the pull requests of every connected repository, and the lines they change.
