# deploy

How Zaltys runs outside a developer machine. `compose/` is for local and single-host use, and `k8s/` holds the production manifests for the r16a cluster at `zaltys.app`. Deployment notes are in `docs/SPEC.md` section 13 and operator duties in `docs/OPERATING.md`.

## Rules specific to this folder

- Never write a secret value into any tracked file. `compose/.env` and `k8s/secret.yaml` are git-ignored and hold the real values. Only `.env.example` and `secret.example.yaml` are tracked.
- App containers (backend, migrate, web) run as non-root with a read-only root filesystem and all capabilities dropped, plus seccomp `RuntimeDefault` in Kubernetes. A workload that needs to write gets an `emptyDir` or tmpfs for that path, never a relaxed context. The compose `db` uses the stock postgres image.
- Every container sets CPU and memory requests and limits, plus liveness and readiness probes.
- Keep `deploy/k8s` in the same minimal style as the other r16a apps, one Deployment and Service per image plus one Ingress. Do not reintroduce kustomize, SOPS or per-resource sprawl without a DECISIONS entry.
- A new `secretKeyRef` in a manifest needs either the key added to `r16a-vault-secret` (the git-ignored `secret.yaml`) and applied first, or `optional: true` when the feature is designed to work without it. Otherwise the rollout fails with `CreateContainerConfigError` (couldn't find key). An optional ref with a missing key leaves the variable unset, and the backend treats an empty value as unset too.
- Validate manifest changes with kubeconform (command in the root `CLAUDE.md`) and the `k8s-manifest-hardening` checklist.

## Compose

- `docker-compose.yml` is prod-like. Services are `db` (`postgres:15.20` pinned by digest like `scripts/ci.sh`, data volume at `/var/lib/postgresql/data`, roles created by `init-roles.sh` on first start), `garage` (`dxflrs/garage:v1.0.1`, the production version, on the internal `storage` network with no published port), `garage-init` (one-shot `curlimages/curl` running `garage/garage-init.sh` against the v1 admin API to assign the node, import the key and create the bucket, idempotent), `migrate` (one-shot, owner role), `backend` and `web` on `127.0.0.1:${R16A_HTTP_PORT:-8080}`. The web container has the pinned IP `10.89.0.10`, the only peer the backend trusts for `X-Forwarded-For`. Logs rotate at 10 MB, 3 files.
- `.env` keys are `POSTGRES_PASSWORD`, `R16A_OWNER_PASSWORD`, `R16A_APP_PASSWORD`, `R16A_PRELOGIN_SECRET`, `R16A_AUTH_PEPPER`, `R16A_PUBLIC_URL`, `R16A_HTTP_PORT`, `R16A_DEV_INSECURE_COOKIE`, `R16A_REGISTRATION_ENABLED`, `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN`, `R16A_S3_ACCESS_KEY_ID`, `R16A_S3_SECRET_ACCESS_KEY`, `R16A_S3_BUCKET`, `R16A_FILE_MAX_BYTES` and `R16A_STORAGE_QUOTA_BYTES`.
- Garage runs as root in a scratch image, like the stock `db`, but with a read-only root filesystem, no capabilities and no new privileges. Its secrets come from the environment, `garage/garage.toml` holds none. Its healthcheck is `/garage status`, because the image has no shell or curl.
- `docker-compose.dev.yml` always starts `db` (the same pinned `postgres:15.20`) on `127.0.0.1:5432` and Garage on `127.0.0.1:3900` (admin API on 3903) with throwaway credentials. The backend tests use that Garage. Profile `backend` adds the backend on 8081, and profile `web` adds nginx on host networking at `127.0.0.1:8080`, proxying to `127.0.0.1:8081`.

## Kubernetes

- Namespace `r16a-vault`. `backend.yaml` (Deployment with a `migrate` init container, Service on 8081), `web.yaml` (Deployment, Service on 8080), `ingress.yaml` (Traefik `websecure`, cert-manager `letsencrypt-prod`, host `zaltys.app`, `/api` to the backend and `/` to web).
- The database is the shared PostgreSQL 15 in `r16a-databases` (Service `postgres`, StatefulSet `postgres`). `provision.sql` creates database `r16a_vault` with roles `r16a_vault_owner` and `r16a_vault_app`, once, by hand.
- Secret `r16a-vault-secret` has keys `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `PRELOGIN_SECRET` and `AUTH_PEPPER`, plus the four file storage keys `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` once Garage is set up. All four S3 refs are `optional: true`, because files are designed to be off without storage (decision Q2). Add all four or none, a partial set stops the backend at startup. Production Garage v1.0.1 runs outside the cluster on 192.168.1.111 and 192.168.1.112, with a bucket and key of Zaltys's own (OPERATING.md 9). Only the init container receives `MIGRATE_DATABASE_URL`. The image pull secret is `registry-r16a-vault`.
- The web Deployment carries `R16A_ANDROID_CERT_FINGERPRINTS` and `R16A_APPLE_APP_IDS`, which feed `/.well-known/assetlinks.json` and `apple-app-site-association` for mobile SSO. Empty values mean mobile SSO fails safely.
- The backend trusts private ranges and Cloudflare's published ranges in `R16A_TRUSTED_PROXY_CIDRS`.
- `networkpolicy.yaml` is the only NetworkPolicy (decision 043, amending 015). It limits backend egress to cluster DNS, PostgreSQL in `r16a-databases` and the two Garage IPs on port 3900. Ingress is not restricted. Enabling OIDC in the cluster needs an egress rule for the provider.

## How images get built and deployed

The web image builds from the repo root workspace. `web/Dockerfile` copies every workspace manifest (`npm ci` checks them all against the lockfile) and installs with `--workspace web`, so the extension's build tools stay out of the image. A new workspace needs its `package.json` copied there too.


`.github/workflows/deploy.yaml` runs on push to `main`, except changes limited to `mobile/`, `docs/` or Markdown, on a self-hosted runner. Jobs `test-backend` (fmt, clippy, tests and the sqlx cache check on a throwaway `postgres:15.20` and Garage v1.0.1, both pinned by digest), `test-web` (shared packages and web), `test-extension` (does not gate the deploy) and `security` (cargo deny, npm audit, OWASP Dependency-Check, Trivy filesystem scan) run in parallel. Each runs its section of `scripts/ci.sh`, which holds the commands and pinned versions; only OWASP and Trivy stay as actions. `build-and-deploy` then builds both images tagged with the commit SHA and `latest`, scans them with Trivy (HIGH and CRITICAL with a fix fail the run), pushes to `registry.r16a.cloud`, sets the SHA in the manifests, applies the four manifests by name and waits for both rollouts. Re-runs restart the deployments, since the image tag is unchanged. Third-party actions are pinned by commit SHA.

## Gotchas

- In `secret.yaml` under `data:`, each value is base64 of the plain string. Encode with `printf '%s' "$value" | base64 -w0`. A trailing newline from `echo`, or a value encoded once instead of twice, gives an `empty host` database error or `string field contains invalid UTF-8` from the container runtime.
- CI applies manifests by name, because `secret.example.yaml` sits in the same folder and applying it would overwrite the real secret.
- Changing the Secret does not restart pods. Run `kubectl -n r16a-vault rollout restart deployment/r16a-vault-backend`.
- `kubectl logs deploy/...` picks an arbitrary pod. During a bad rollout, list pods by creation time and read the newest one.
- `AUTH_PEPPER` must never change after the first account exists, or every login fails. Keep a copy outside the cluster.
- Root `.gitignore` still lists `*.dec.yaml` from the removed SOPS setup. It is harmless.
