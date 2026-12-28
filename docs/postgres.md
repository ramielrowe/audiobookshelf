# Using Postgres

Audiobookshelf stores its data in an SQLite file in the config folder. It can use a Postgres database instead.

**Postgres support is experimental.** SQLite is the default and is the right choice for most servers. Keep backups if you try Postgres.

- [Requirements](#requirements)
- [Set up a new server](#set-up-a-new-server)
- [Move an existing server to Postgres](#move-an-existing-server-to-postgres)
- [Backups](#backups)
- [Move back to SQLite](#move-back-to-sqlite)
- [Differences from SQLite](#differences-from-sqlite)
- [Troubleshooting](#troubleshooting)

## Requirements

- A version of the server that supports Postgres. Older versions ignore `DATABASE_URL` and use SQLite. When Postgres is in use, the log says so at startup.
- Postgres 13 or later. The server is tested on versions 13, 16 and 18.
- A database that uses the UTF8 encoding, which is the default of the official Docker image, and a Postgres build with ICU.
- A user that can create tables and collations in the `public` schema of that database. The owner of the database can. The user's `search_path` must not put another schema first.
- One Audiobookshelf server for each database. Several servers can't share one.

The config and metadata folders are still needed, for covers, logs and backups.

On an existing Postgres server, you can create the user and the database like this:

```sql
CREATE USER audiobookshelf PASSWORD 'choose-a-password';
CREATE DATABASE audiobookshelf OWNER audiobookshelf ENCODING 'UTF8' TEMPLATE template0;
```

## Set up a new server

Set the `DATABASE_URL` environment variable:

```
DATABASE_URL=postgres://user:password@host:5432/database
```

Percent-encode special characters in the password. For example, write `p@ss/word` as `p%40ss%2Fword`.

This is an example `docker-compose.yml`. Set `POSTGRES_PASSWORD` in an `.env` file next to it, using only letters and digits so that it needs no encoding.

```yaml
services:
  audiobookshelf:
    image: ghcr.io/advplyr/audiobookshelf:latest
    ports:
      - 13378:80
    environment:
      DATABASE_URL: postgres://audiobookshelf:${POSTGRES_PASSWORD}@postgres:5432/audiobookshelf
    volumes:
      - ./audiobooks:/audiobooks
      - ./podcasts:/podcasts
      - ./metadata:/metadata
      - ./config:/config
    depends_on:
      postgres:
        condition: service_healthy
    restart: unless-stopped

  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: audiobookshelf
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: audiobookshelf
    volumes:
      - ./postgres:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U audiobookshelf -h 127.0.0.1']
      interval: 5s
      retries: 20
    restart: unless-stopped
```

The server creates its tables when it starts. It exits if it can't reach the database at that moment, so keep the restart policy and the health check.

From version 18, the Postgres image needs its volume at `/var/lib/postgresql` instead of `/var/lib/postgresql/data`. Changing the image to another major version doesn't upgrade the data. Make a backup in Audiobookshelf first, and restore it on a new Postgres database.

### Encrypted connections

Connections are not encrypted unless the URL asks for it:

| Add to the URL                                    | Result                                                    |
| ------------------------------------------------- | --------------------------------------------------------- |
| `?sslmode=verify-full`                            | Encrypted, and the certificate of the database is checked |
| `?sslmode=verify-full&sslrootcert=/config/ca.crt` | The same, with your own certificate authority             |
| `?sslmode=no-verify`                              | Encrypted, but the certificate is not checked             |

`?sslmode=require` checks the certificate too, unlike in other Postgres programs.

## Move an existing server to Postgres

The `--copy-to-postgres` option copies the SQLite database to an empty Postgres database. It only reads the SQLite database, so you can go back by removing `DATABASE_URL`. The server then has the data from before the move, without anything that changed on Postgres. To keep those changes, [move back with a backup](#move-back-to-sqlite).

1. Make a backup on the **Backups** page, and download it.
2. Add Postgres and `DATABASE_URL` to your setup, as in the example above, but don't start the server yet. The config folder needs free space for a temporary copy of `absdatabase.sqlite`.
3. Stop the server. Changes made on SQLite after the copy starts are not copied.

   ```sh
   docker compose pull audiobookshelf
   docker compose stop audiobookshelf
   ```

4. Do a dry run. It copies everything, reports what it found and undoes the copy.

   ```sh
   docker compose run --rm audiobookshelf node dist-server/index.js --copy-to-postgres --dry-run
   ```

5. Read the end of the output. SQLite accepts some values that Postgres can't store, such as text in a number column. The report lists each column where such data will be changed or left out.
6. Do the same without `--dry-run`, and then start the server.

   ```sh
   docker compose run --rm audiobookshelf node dist-server/index.js --copy-to-postgres
   docker compose up -d
   ```

With the Debian package, add a line such as `DATABASE_URL='postgres://user:password@host:5432/database'` to `/etc/default/audiobookshelf`. Then run the command with those settings, as the user that the server runs as:

```sh
sudo systemctl stop audiobookshelf
sudo -u audiobookshelf sh -c 'set -a; . /etc/default/audiobookshelf; exec /usr/share/audiobookshelf/audiobookshelf --copy-to-postgres --dry-run'
```

The command stops without changing anything if the Postgres database already has users or libraries. If it was interrupted or failed, you can run it again. An interrupted copy can leave a `copy-temp-…` folder in the config folder. The next copy deletes it, or you can.

Libraries point to the same folders as before, and users stay signed in.

## Backups

Scheduled and manual backups work as usual. A backup made on Postgres contains an SQLite file, so it can be restored on either kind of database.

- Restoring needs free space in the config folder for the SQLite file of the backup.
- Backups made by version 2.3.3 or earlier can only be restored on SQLite.
- A backup can take a while on a large library. The server keeps working.

You can also use Postgres tools such as `pg_dump`. They don't include the covers in the metadata folder.

## Move back to SQLite

1. Make a backup and download it.
2. Stop the server, and remove `DATABASE_URL` from its settings.
3. If the config folder still has an `absdatabase.sqlite`, it is the database from before the move. Rename it if you want to keep it.
4. Start the server. If you renamed the file, create a temporary root user.
5. Upload the backup on the **Backups** page and restore it. This also brings back your own users.
6. Restart the server, and sign in again.

If the config folder still has data from a version before 2.3.0, a new SQLite database starts with that data instead of asking for a root user. Restoring the backup replaces it.

## Differences from SQLite

- **Sorting:** titles and names that start with an accented letter are sorted next to the letter without the accent. SQLite puts them after Z. Spaces and punctuation can also be sorted differently.
- **Upper and lower case:** Postgres ignores the case of all letters, such as É and é, when it compares names. SQLite only does so for A to Z.
- **Ids that are not UUIDs:** other apps can choose the id of a listening session. An id that isn't a UUID gets a different one on Postgres, which is always the same for the same id.

## Troubleshooting

| Message                                                                                    | What to do                                                                                                                            |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL must look like postgres://…`                                                 | Check the URL, and percent-encode special characters in the password.                                                                 |
| `Postgres 13 or later is required`                                                         | Upgrade Postgres.                                                                                                                     |
| `The Postgres database must use the UTF8 encoding`                                         | Create a new database with `CREATE DATABASE audiobookshelf ENCODING 'UTF8' TEMPLATE template0`.                                       |
| `The Postgres database is empty. The data in "…absdatabase.sqlite" is not used or changed` | The server started on Postgres without your existing data. [Copy it](#move-an-existing-server-to-postgres), or remove `DATABASE_URL`. |
| `permission denied for schema public`                                                      | Make the user the owner of the database: `ALTER DATABASE audiobookshelf OWNER TO audiobookshelf`.                                     |
| `New tables must be created in the Postgres schema "public"`                               | Run `ALTER USER audiobookshelf SET search_path = public`.                                                                             |
| `The Postgres database has tables of something else`                                       | Use a database that no other application uses.                                                                                        |
| `self-signed certificate`                                                                  | Set `sslrootcert`, or use `sslmode=no-verify` on a network that you trust.                                                            |
| `The Postgres database already has users or libraries`                                     | Use an empty database, or delete the data in this one if you don't need it.                                                           |

If the server stops while Postgres is unavailable, start it again when Postgres is back. A restart policy does this for you.

For writing migrations that work on both databases, see the [migrations readme](../server/migrations/readme.md).
