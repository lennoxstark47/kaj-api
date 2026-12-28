# Files on issues

People can attach files to issues. The files are kept in a private S3 bucket, or in a folder on this server. Without either, the buttons for files don't show, and the rest of Kaj works as always.

Files always go through Kaj's API, in both directions. Nobody gets an address in the bucket, so the bucket needs no CORS rule, no public access and no CloudFront. The web app sends a file in parts of 4 MB, so the limit of 5 MB in nginx doesn't have to change.

## Settings

In `deploy/.env`. A `.env` from before this feature doesn't have these lines yet, so add them. Set the first four, or `ATTACHMENTS_DIR`, or nothing. Kaj refuses to start with only some of the four, or with both kinds.

| Setting                | What it is                                                                 |
| ---------------------- | -------------------------------------------------------------------------- |
| `S3_BUCKET`            | The name of the bucket. Small letters, numbers and dashes                  |
| `S3_REGION`            | Such as `eu-central-1`                                                     |
| `S3_ACCESS_KEY_ID`     | Of a user that can only use this bucket                                    |
| `S3_SECRET_ACCESS_KEY` | Its secret                                                                 |
| `S3_ENDPOINT`          | Only for a server that isn't Amazon's, such as `https://minio.example.com` |
| `ATTACHMENTS_DIR`      | Instead of S3: `/var/lib/kaj/files`, which is a Docker volume              |
| `ATTACHMENTS_MAX_MB`   | The largest file. 50 if not set, 500 at most                               |

Then, in `deploy`:

```sh
docker compose up -d
docker compose exec api node dist/cli.js files check
```

The second command writes, reads and deletes a small file, and says "Attachments work". Otherwise it says what S3 answered:

| It says                        | Look at                                                      |
| ------------------------------ | ------------------------------------------------------------ |
| `S3 answered 403 AccessDenied` | The policy of the user, and the name of the bucket in it     |
| `403 InvalidAccessKeyId`       | `S3_ACCESS_KEY_ID`                                           |
| `403 SignatureDoesNotMatch`    | `S3_SECRET_ACCESS_KEY`. A letter is missing, or one too many |
| `400` or `301`                 | `S3_REGION`                                                  |
| `404 NoSuchBucket`             | `S3_BUCKET`                                                  |
| `S3 did not answer`            | Whether the server reaches the internet                      |

The steps in AWS are in the project's documents, `docs/attachments-s3-setup.md`.

The user needs `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `BUCKET/*`, and nothing else.

## Backups

**The dump of the database doesn't have the files.** It has their names and who added them.

- **S3:** Amazon keeps each file in several places. Turn on versioning, with a rule that removes old versions after 30 days. Then a file that is deleted or overwritten by mistake can be brought back in that time.
- **On this server:** copy the volume too, right after the database: `docker run --rm -v kaj-prod_files:/files:ro -v /var/backups/kaj:/backup debian:bookworm-slim tar czf /backup/files-$(date +%F).tar.gz -C /files .`

After an older dump is restored, files that were added since are still in the storage, and nobody sees them. Files that were deleted since show again, and open for as long as their bytes are kept.

## What happens to deleted files

A file that is deleted in Kaj can't be opened from that moment. Its bytes are erased 30 days later. A file that was added to an issue that was never created is erased after 7 days. Kaj does both by itself, every hour.

## Moving from one to the other

The names are the same in both: `WORKSPACE/FILE/PART`. Stop the API, copy everything (`aws s3 sync`), change the settings and start again.
