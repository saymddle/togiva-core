# Deploying the API

The API runs two ways from the same code:

| Host | Entry | Background jobs |
| --- | --- | --- |
| Long-running (container, VM) | `src/server.ts` (`pnpm --filter @togiva/api start`) | `src/worker.ts` as a second process |
| Vercel (serverless) | `src/vercel.ts`, bundled by `scripts/build-vercel.mjs` | `POST /internal/jobs/tick` once a minute |

## Vercel

Create a project from this repository with **Root Directory** `apps/api`.
`apps/api/vercel.json` runs `node scripts/build-vercel.mjs`, which bundles the
API and the workspace packages (from source) into one Node.js 22 function using
the Build Output API (`.vercel/output`). Every path routes to it.

Environment variables (see `src/config.ts`):

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Supabase **transaction pooler** (port 6543), login role granted `togiva_app` and `togiva_service` (DATABASE.md) |
| `DATABASE_POOL_MAX` | `2` (one small pool per warm function instance) |
| `AUTH_JWKS_URL` | `https://<ref>.supabase.co/auth/v1/.well-known/jwks.json` (or `AUTH_JWT_SECRET`) |
| `AUTH_ISSUER` | `https://<ref>.supabase.co/auth/v1` |
| `CONNECTION_CODE_HMAC_KEYS` | `1:<base64 of 32 random bytes>` |
| `CORS_ALLOWED_ORIGINS` | the three app origins, comma-separated |
| `TRUST_PROXY` | `true` |
| `JOBS_TICK_KEY` | 32+ random characters; enables the tick endpoint |

### Background jobs on Vercel

There is no long-running worker. Something calls

```
POST /internal/jobs/tick
x-togiva-jobs-key: <JOBS_TICK_KEY>
```

once a minute. Each call enqueues the periodic jobs (code sweep and reward
hold sweep every minute, reconcile hourly, inactivity expiry daily; each is
idempotent per period) and then drains the queue for up to 20 seconds. Without
the key set, the endpoint is not registered.

The caller is Supabase `pg_cron` with `pg_net`, keeping the key in Supabase
Vault:

```sql
select vault.create_secret('<JOBS_TICK_KEY>', 'togiva_jobs_tick_key');
select cron.schedule('togiva-jobs-tick', '* * * * *', $$
  select net.http_post(
    url := 'https://<api host>/internal/jobs/tick',
    headers := jsonb_build_object('x-togiva-jobs-key',
      (select decrypted_secret from vault.decrypted_secrets where name = 'togiva_jobs_tick_key')),
    timeout_milliseconds := 25000);
$$);
```

The API deployment must be reachable without Vercel Authentication for the
tick (and for the apps' browser calls), so protect only the app frontends.
