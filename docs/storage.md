# File storage

!!! info "For operators"

    Where uploaded and generated files are kept, and moving them to an S3 bucket.

Cerea keeps the files it handles in one place: attachments and the text read from them, files the
assistant produces, knowledge-base uploads, project documents and Office previews. Chats, settings
and the index of files always stay in MongoDB.

You choose one backend for the whole deployment with environment variables; there is no screen for
it.

| Backend              | Setting                            | What it is                                                                                                                                               |
| -------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GridFS** (default) | `CHAT_BLOB_STORE=gridfs`, or unset | Files inside MongoDB. Nothing to run or configure.                                                                                                       |
| **S3**               | `CHAT_BLOB_STORE=s3`               | Files in a bucket of an S3-compatible store: AWS S3, Cloudflare R2, Backblaze B2, MinIO, Ceph, or RustFS, which the [deploy kit](deploy-kit.md) can run. |

Use GridFS unless you have a reason not to, such as a small or managed MongoDB, object storage you
already run, or files that should survive independently of the database.

## How it works

Downloads go through the chat, so the browser never talks to the bucket: the bucket needs no public
access and no CORS. Object keys contain no file name, owner or chat.

At start, the chat checks the store by writing, reading and deleting a small object under your
prefix. A wrong setting, a missing bucket or refused credentials **stop the chat from starting**,
with the reason in the log.

## Settings (S3)

All are environment variables of the chat (in the kit, `.env`).

| Variable                                             | Meaning                                                                                                                                                                                |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAT_BLOB_STORE`                                    | `gridfs` (default) or `s3`.                                                                                                                                                            |
| `CHAT_S3_ENDPOINT`                                   | The store's URL, for example `https://s3.eu-central-003.backblazeb2.com`. Empty means AWS S3.                                                                                          |
| `CHAT_S3_REGION`                                     | The region. Required on AWS; elsewhere it defaults to `us-east-1`, which most stores accept whatever they call theirs.                                                                 |
| `CHAT_S3_BUCKET`                                     | The bucket. It must exist unless `CHAT_S3_CREATE_BUCKET=true`.                                                                                                                         |
| `CHAT_S3_ACCESS_KEY_ID`, `CHAT_S3_SECRET_ACCESS_KEY` | The keys. Set both or neither: with neither, the standard AWS credential chain is used (environment, shared files, an instance or task role).                                          |
| `CHAT_S3_FORCE_PATH_STYLE`                           | `true` addresses the bucket as `host/bucket/key`, which self-hosted stores need; `false` as `bucket.host/key`, which AWS uses. Default `true` when an endpoint is set, `false` on AWS. |
| `CHAT_S3_PREFIX`                                     | A key prefix, for example `cerea/`, to share one bucket between deployments.                                                                                                           |
| `CHAT_S3_SSE`                                        | Server-side encryption: `AES256`, or `aws:kms` (with `CHAT_S3_SSE_KMS_KEY_ID` to name the key). Empty leaves it to the bucket's default.                                               |
| `CHAT_S3_CREATE_BUCKET`                              | `true` creates the bucket at start when it does not exist. The kit sets it for its own RustFS.                                                                                         |

The credentials need `s3:ListBucket` on the bucket (without it, a missing object answers 403
instead of 404) and `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on the objects under the
prefix; with `CHAT_S3_CREATE_BUCKET`, also `s3:CreateBucket`. A least-privilege AWS policy for the
prefix `prod/`:

```json
{
	"Version": "2012-10-17",
	"Statement": [
		{
			"Effect": "Allow",
			"Action": "s3:ListBucket",
			"Resource": "arn:aws:s3:::example-cerea-files",
			"Condition": { "StringLike": { "s3:prefix": ["prod/*"] } }
		},
		{
			"Effect": "Allow",
			"Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
			"Resource": "arn:aws:s3:::example-cerea-files/prod/*"
		}
	]
}
```

### Examples

AWS S3, credentials from the instance role:

```sh
CHAT_BLOB_STORE=s3
CHAT_S3_REGION=eu-west-1
CHAT_S3_BUCKET=example-cerea-files
CHAT_S3_PREFIX=prod/
CHAT_S3_SSE=AES256
```

Cloudflare R2 (the endpoint carries your account id; the region is `auto` or
left to the default):

```sh
CHAT_BLOB_STORE=s3
CHAT_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
CHAT_S3_BUCKET=cerea-files
CHAT_S3_ACCESS_KEY_ID=...
CHAT_S3_SECRET_ACCESS_KEY=...
```

Backblaze B2 (use the endpoint and region shown on the bucket's page):

```sh
CHAT_BLOB_STORE=s3
CHAT_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com
CHAT_S3_REGION=eu-central-003
CHAT_S3_BUCKET=cerea-files
CHAT_S3_ACCESS_KEY_ID=...
CHAT_S3_SECRET_ACCESS_KEY=...
```

MinIO, Ceph or any other self-hosted store:

```sh
CHAT_BLOB_STORE=s3
CHAT_S3_ENDPOINT=https://minio.internal.example:9000
CHAT_S3_BUCKET=cerea
CHAT_S3_ACCESS_KEY_ID=...
CHAT_S3_SECRET_ACCESS_KEY=...
# path-style is the default with an endpoint; set CHAT_S3_FORCE_PATH_STYLE=false
# only for a store that requires bucket.host addressing
```

RustFS, bundled with the deploy kit: `./configure --object-store && docker
compose up -d` (see [the kit](deploy-kit.md#object-storage-for-files-rustfs-profile)).

!!! note "Path-style or virtual-hosted"

    Virtual-hosted style (`bucket.host`) needs a wildcard DNS name and, over HTTPS, a wildcard
    certificate, which self-hosted stores rarely have. If a store answers "bucket not found" or
    fails TLS with a name like `cerea.minio.internal`, use path style.

## Moving an existing deployment from GridFS to S3

Never change `CHAT_BLOB_STORE` on a deployment that already holds files
without copying them: the chat would look for them in the bucket and find
nothing. The migration tool, `scripts/blobs-migrate.mjs`, is in the chat image.
It copies every GridFS file to the bucket under the same id, with the same
name, size, date and metadata, so every reference stays valid. It is
idempotent and resumable, and it never deletes anything unless you ask.

1. **Back up** MongoDB (see the kit's Backup and restore).
2. **Set the target** in the environment but leave `CHAT_BLOB_STORE` alone for
   now: the `CHAT_S3_*` variables, and the bucket created (or
   `CHAT_S3_CREATE_BUCKET=true`). Restart the chat so the container sees them.
3. **Dry run.** It counts what would be copied and writes nothing:

   ```sh
   docker compose exec chat node scripts/blobs-migrate.mjs --dry-run
   ```

4. **First copy.** Users can keep working; the chat is still on GridFS:

   ```sh
   docker compose exec chat node scripts/blobs-migrate.mjs --verify
   ```

   It prints progress and a summary: copied, already there, failed. A file that
   fails is reported with its id and the reason (exit status 1): fix the cause
   and run it again, files already copied are skipped. Each re-run also
   refreshes the metadata of files copied earlier and removes from the bucket
   files that were deleted in GridFS since.

5. **Final copy, with the chat stopped.** Stop the chat so nothing changes
   while the last differences are copied, then run the tool in a one-off
   container:

   ```sh
   docker compose stop chat
   docker compose run --rm chat node scripts/blobs-migrate.mjs --verify
   ```

6. **Switch and start.** Set `CHAT_BLOB_STORE=s3` and start the chat
   (`docker compose up -d`). The start-up check must pass.
7. **Verify** in the app: open an old chat with an attachment, download a
   generated file, open a knowledge-base document. Nothing should be missing.
8. **Clean up**, once you are satisfied and have a backup of the bucket. With the
   chat on s3 the tool copies nothing: it reads both copies back, compares size
   and sha256, and deletes a GridFS copy only when its bucket copy verified.
   GridFS files with no verified copy (deleted since the switch) are left alone
   and reported:

   ```sh
   docker compose exec chat node scripts/blobs-migrate.mjs --delete-source
   ```

   It refuses to run unless `CHAT_BLOB_STORE=s3`. MongoDB then keeps the index
   and nothing else; its disk space comes back after a compaction or an initial
   sync of a replica.

**Never run the copy (steps 4 and 5) after the switch**, and do not switch back
to GridFS on a deployment that has run on s3: the tool refuses to copy while
`CHAT_BLOB_STORE=s3`, because a file a user deleted since the switch would
otherwise come back from the old GridFS copy.

Options: `--bucket files|codeOutputs|all` (default all), `--concurrency N`
(default 4), `--verify` (compare sha256 of both copies; implied by
`--delete-source`).

There is no automated way back. To return to GridFS, copy the files back by
hand or restore the backup from step 1.

## Backups

With S3, the files are in the bucket and their index is in MongoDB: **back up both from the same
moment**, or use the store's own replication and versioning for the bucket.

The kit's backup does this: its
[restic sidecar](https://github.com/paoloviviani/Cerea/blob/main/kit/README.md#example-backups-with-restic)
copies the bucket (the bundled RustFS or your own) after the MongoDB dump and stores both in one
snapshot, which needs room on the host for a second copy of the bucket (`BACKUP_OBJECTS=no` turns it
off). The kit's manual "Backup and restore" uses rclone. **Copying the `rustfs-data` volume of a
running store is not a safe backup.**

If a restored MongoDB names files the bucket no longer has, they show as missing. Extra objects in
the bucket are harmless but waste space.
