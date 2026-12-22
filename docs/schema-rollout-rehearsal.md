# Schema rollout rehearsal

Use a disposable PostgreSQL database and two compatible packed SDK versions.
Build and pack each version from its recorded commit. The candidate must add
at least one migration to the baseline. Set `DATABASE_URL` to the disposable
database, then run:

```sh
node scripts/rehearse-schema-rollout.mjs /path/to/baseline.tgz /path/to/candidate.tgz
```

The script creates a uniquely named schema, installs each tarball in its own
temporary consumer, initializes the baseline, seeds a synthetic deposit and
reads it. It initializes the candidate to apply migrations, then reads the
deposit with both consumers. The output records package versions, tarball
checksums, migration names and read results. Save that output with the commit
IDs used to build the packages. The script drops its own schema on exit.
