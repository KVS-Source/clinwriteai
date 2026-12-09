# Local dev setup — things that fail quietly

Found while running a full source → protocol test locally against the shared staging database
(2026-12-09). Each of these gave a confusing symptom rather than an error.

## 1. Redis must be running

The API and the worker need Redis (`REDIS_URL` in `apps/api/.env`, default `localhost:6379`).
Without it the API still starts and `/health` answers, but some routes (for example `GET /admin/users`)
hang until the client times out, and the log fills with `redis error` warnings. Nothing says "start Redis".

```bash
redis-server --port 6379 --requirepass local-redis-password   # password as in REDIS_URL
```

## 2. The Prisma client must match the schema

A stale generated client does not fail at startup. It fails per request, for example
`Unknown argument cacheWriteTokens`, and some callers swallow that and fall back
(the source classifier then reports `fallbackReason: "ai_unavailable"` with no cause).

`npm run dev` in `apps/api` and `apps/worker` now runs `prisma generate` first. It only rewrites the
client in `node_modules`; it never touches a database.

## 3. A shared staging database can be ahead of your checkout

`apps/api/.env` points at the shared staging database. Its pipeline applies migrations when someone
deploys, so staging can be newer than your branch. Old code then queries columns that no longer exist
and routes return 500 (`P2022 … column … does not exist`).

Fix: `git pull`, `npm install`, restart. To see where staging is:
`select migration_name from _prisma_migrations order by finished_at desc limit 3;`
Compare it with the newest folder in `apps/api/prisma/migrations`.

Never run `db:migrate` or `db:seed` against staging.

## 4. Acting as another user locally

With `AUTH_BYPASS_EMAIL` set, send `X-Demo-Persona: <user id>` to act as that user, and
`X-Active-Role: pm|contributor` to work as one of two held roles. Whatever you do is recorded in the
audit log under that person, and the log cannot be edited.
