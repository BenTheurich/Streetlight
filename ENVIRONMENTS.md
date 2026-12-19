# Environment variables

The local SQLite database is generated at `web/data/streetlight.db`.

Store local values in the ignored `web/.env.local` file:

| Variable | Used for | Required restrictions |
|---|---|---|
| `GOOGLE_MAPS_BROWSER_API_KEY` | Labeled hybrid Satellite view and church-address suggestions | Maps JavaScript API, Places API (New), and approved HTTP referrers only |
| `GOOGLE_MAPS_SERVER_API_KEY` | Server-side church-address geocoding | Geocoding API plus server-origin restrictions; never exposed to the browser |
| `STREETLIGHT_PYTHON` | Optional Overture importer executable | Set only when `python` is not the desired executable |
| `SSL_CERT_FILE` | Optional CA bundle for DuckDB HTTPS imports | Set only when the Python/OpenSSL installation has no usable certificate store |
| `WORKOS_CLIENT_ID` | WorkOS AuthKit application | Staging client ID for local work; separate production value in ignored deployment configuration |
| `WORKOS_API_KEY` | WorkOS server API | Secret server value; never exposed to the browser |
| `WORKOS_COOKIE_PASSWORD` | AuthKit session-cookie encryption | Random value at least 32 characters long |
| `NEXT_PUBLIC_WORKOS_REDIRECT_URI` | AuthKit callback URL | `http://localhost:3000/auth/callback` locally; exact deployed HTTPS callback in production |
| `STREETLIGHT_PILOT_WORKOS_ORGANIZATION_ID` | Maps the seeded founder church to WorkOS | Exact WorkOS organization ID for the founder church |
| `STREETLIGHT_FOUNDER_EMAIL` | Founder-only pilot request review | Optional override; defaults to `bentheurich@gmail.com` |

The browser key is intentionally visible in the rendered map request and must be protected by
API and referrer restrictions. The server key must never use a browser-visible `NEXT_PUBLIC_`
name.

The ordinary Map view uses MapLibre and works without `GOOGLE_MAPS_BROWSER_API_KEY`. Satellite
and address suggestions require that browser key. Address changes require
`GOOGLE_MAPS_SERVER_API_KEY`; the existing saved address and location remain usable without it.
Church onboarding falls back to manual address entry without the browser key, but its Google
suggestions require Places API (New) to be enabled for that key's project.

Install the pinned importer dependency with:

```powershell
python -m pip install -r web/importer/requirements.txt
```

Overture import requires network access to its public S3 data but no API key. Streetlight
explicitly uses anonymous access and does not reuse ambient AWS credentials.
See [Overture releases](#overture-releases) for source selection, checks, and upgrades.

On Windows, point `STREETLIGHT_PYTHON` at the prepared importer environment when the Microsoft Store
Python alias is unusable. If DuckDB reports a certificate verification error, point
`SSL_CERT_FILE` at a trusted local CA bundle such as Git for Windows' `ca-bundle.crt`.

## Overture releases

The importer selects a release for each import; no release is pinned. It reads the public
[release catalog](https://stac.overturemaps.org/catalog.json) and tries up to three releases,
newest first. A release is usable when:

- its own metadata names the same release and a 2.x schema version; and
- roads, addresses, buildings, and land use each have a file whose consumed columns have supported
  types and can be read by the production query.

If a release is missing or incompatible, the importer warns and tries the next one. A network,
timeout, or provider error stops the import instead, so a brief outage cannot choose older
geography. This check proves that the data can be read. It does not measure geographic quality.

After choosing a release, an import reads that release's file index,
`<release>/collections.parquet` on `stac.overturemaps.org`, and opens only the data files whose
bounding box touches the region. The index only narrows which files are opened, so the imported data
is unchanged as long as Overture's index is accurate. A dataset is read in full, as before, when the
index cannot be read, lists no file for that dataset in the region, or names a file outside the
release's own public data directory. The importer then logs
`WARNING: Overture file index unusable for ...` and continues. That import is slower, and the
15-minute limit still applies. See the
[December 19 measurements](docs/benchmarks/2026-12-19-import-file-index.md).

Overture keeps public data for
[at most 60 days](https://docs.overturemaps.org/release-calendar/#data-retention-policy), normally
two monthly releases. An image built from commit `696e295` still requests only `2026-10-21.0`, so
its new imports will fail once Overture removes that release, expected around December 20, 2026.

### Check the source

From the repository root, with the importer dependency installed:

```powershell
python -m web.importer.overture_import --check-source
```

The check uses anonymous public reads. It starts no import and opens no database. It prints the
selected release, schema version, age, and approximate retention date, then exits 0 for `OK` or 1
for `AT RISK`. DuckDB may download extensions into the user's home directory. For a deployment, run
the check in a [disposable container](DEPLOYMENT.md#4-check-the-map-source-with-the-new-image), not
in the production one.

| Result | Meaning | Action |
|---|---|---|
| `WARNING: newer release incompatible` | Imports use an older release because the newest failed a metadata, schema, or query check | Follow [support a new schema](#support-a-new-schema) before the fallback release expires |
| `WARNING: newer release unavailable` | The catalog lists a release whose metadata or files are missing | Rerun later. If it persists, check Overture's release notes |
| Selected release is at least 45 days old | No newer usable release was found and at most about 15 days of retention remain | Check the [release calendar](https://docs.overturemaps.org/release-calendar/) and any skipped-release warnings |
| No release selected (`transient`) | A network, timeout, or provider error stopped the check | Rerun. If it persists, check network access and certificates |
| No release selected (`unavailable` or `incompatible`) | New imports cannot run | Keep saved regions as they are and fix the importer before retrying |

### GitHub check

[`overture-source.yml`](.github/workflows/overture-source.yml) runs the same command on a GitHub
runner with a 10-minute limit. It uses no Streetlight secrets and never contacts the application or
its database. An `AT RISK` result fails the run.

- Manual: choose **Run workflow** under **Actions > Overture source check**.
- Weekly: Thursdays at 15:17 UTC, only when the repository Actions variable
  `STREETLIGHT_OVERTURE_CHECKS` is exactly `true`. Otherwise the scheduled job is skipped. Setting
  the variable needs Ben's approval.

The workflow sends no messages itself. GitHub may still notify a user about runs according to their
[notification settings](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs).
GitHub also disables scheduled workflows in a public repository after 60 days without repository
activity, so an absent run is not a passing check.

### Saved releases

Each successful import stores its release with the geographic generation. A newer Overture release
does not refresh saved regions, at startup or on save. The next import-required save uses the
release selected then. Saved geography from `2026-08-19` or later stays reusable when its normalizer
version, quality record, and footprint still satisfy the import rules. The server log records the
job ID, release, and schema version selected for each import.

### Review each monthly release

1. Run the source check and read the release notes for changes to the four datasets.
2. Run the fixed geographic benchmarks with a new cache directory named for the release:

   ```powershell
   python -m web.importer.run_benchmark --area all --cache-dir tmp/benchmark-YYYY-MM-DD
   ```

   The benchmark selects its release the same way an import does. Confirm the `release` and
   `schemaVersion` in its output. Caches from another release or schema version are ignored.
3. Compare the results with the thresholds in [PRODUCT.md](PRODUCT.md) and record them in
   `docs/benchmarks/`. Investigate any holdout below the usable floor; do not change thresholds to
   fit a release. [October release validation](docs/benchmarks/2026-10-31-overture-release.md) is an
   example.
4. Update the source notices. In the
   [attribution file history](https://github.com/OvertureMaps/docs/commits/main/docs/_generated_attribution.mdx),
   find that month's attribution update and add its commit permalink to `web/public/map-data.html`.
   Add any new supplier of roads, addresses, buildings, or land use to the page's summary. Keep the
   older links for saved geography.

Imports can select a release before this review is finished. Until its permalink is added, the
credits page directs readers to Overture's current attribution page and the same file history.

### Support a new schema

The importer and the TypeScript boundary accept only schema 2.x, from release `2026-10-21` onward at
the TypeScript boundary. For another major version, compare the upstream schema changelogs with
`CONSUMED_TYPES` and the four production queries. Update both version checks, the shared process
fixture, and their tests, then complete the monthly review. Do not widen the version check alone.

## WorkOS staging setup

In the WorkOS dashboard:

1. Keep public signup disabled and enable email/password only. Do not enable social login.
2. Add `http://localhost:3000/auth/callback` as the staging redirect URI.
3. Set `http://localhost:3000/login` as the sign-in endpoint.
4. Set `http://localhost:3000/` as the default logout URI.
5. Put the founder church's organization ID in
   `STREETLIGHT_PILOT_WORKOS_ORGANIZATION_ID`, then run `pnpm db:seed`.

The seed command loads `web/.env.local` and stores that organization ID on the founder church.
The founder's Pilot requests page creates each approved church organization and first invitation.
That live action is intentionally not exercised by automated tests.

## Phase 8 founder browser check

This check sends one real WorkOS invitation and should be run only when the founder is ready:

1. In a signed-out browser, open `/` and submit one unique pilot request from the landing drawer.
2. Sign in as the configured founder, open **Pilot requests**, and confirm the request appears once.
3. Correct the church name or invitation email if needed, then choose **Approve and invite**.
4. Open the invitation in a separate browser profile and sign in as the invited administrator.
5. Confirm the church name, enter the full church address and time zone, and continue.
6. Verify Streetlight opens a one-mile circular Territory Setup with no imported streets.
7. Save Territory Setup once, then confirm Coverage, Generate packets, and Reconcile become
   available.

The application reads these values from the environment loaded by Next.js. The repository-root
`.env.local` is not an application configuration source; use `web/.env.local` for local values.

## Phase 11 account review

Church account uses the same WorkOS staging organization as the administrator workspace. Every
authenticated request checks that the user still has an active membership in its organization.
Removing an administrator therefore denies their next request even if their session token has not
expired. If WorkOS cannot verify membership, the request is denied.

Migration `029_church_access.sql` adds the church access label. The established founder seed church
receives `founding`; other churches default to `standard`. A founder may assign `sponsored` to an
explicitly selected church through a database maintenance action. Account has no label-editing
endpoint. Changing a label does not grant membership or alter workflow permissions.

The September 6 account preview on port 4201 uses copied demo geography and simulated WorkOS
accounts. Its invitations send no email. The canonical local database has not received this
migration as part of the review setup.

Ben separately authorized a real browser check using 10 Minute Mail and disposable credentials.
It ran on port 3000 from `tmp/phase11-workos-staging-20260906` with a fresh migrated and seeded
database and a separate WorkOS staging organization. Email delivery, hosted invitation acceptance,
revocation, and removal passed. The removed administrator's existing session received 404 from
Account and 403 from the administrator and Coverage APIs. Both test users and the disposable
organization were deleted afterward, and their absence was verified. Ben's password, canonical
database, and original founder membership were unchanged. Automated regression tests continue
to use fake providers and must not send invitations or create WorkOS organizations.

The shared support email in `web/components/PublicSiteFooter.tsx` is `bentheurich@gmail.com`.
See [Phase 11 account review](docs/PHASE_11_ACCOUNT_REVIEW.md) for the recorded checks and preview links.

Production and recovery configuration belongs to Phase 12. Its deployment gate includes the
approved Google quotas, server-key restrictions, public-request rate control, and deployed workflow.
Ben deferred scheduled and off-machine backups for the pilot; configure them and prove recovery
before a real release.

## Founder account visibility

The founder-only `/church-accounts` page and `/api/founder/church-accounts` API read church
configuration, packet states, recorded activity, and persisted import jobs. WorkOS remains the
administrator roster and invitation-state authority. These founder reads do not require the
founder to join each church, and the existing configured-founder authorization must run first.
Opening or refreshing `/pilot-requests` also reads the current WorkOS invitation state.

Migration `031_account_activity.sql` adds local activity storage. Recording begins after that
migration is applied and the new application is deployed. Automated checks use disposable
databases and fake identity providers; they never create organizations or send invitations.
The activity log contains actor identifiers and existing name/email values, named operations,
outcomes, target identifiers, and timestamps. It excludes request bodies and provider secrets.
Recording failure must not change an application's successful business response.

## Phase 12 production configuration

The repository-root Dockerfile contains the application, importer, and Chromium PDF renderer.
The approved target is `/home/ben/Projects/Streetlight` on `gb-dev`, published at
`https://streetlight.bentheurich.com`. Root `compose.yaml` runs the application and `cloudflared`
on a private Docker network. The tunnel reaches the application's container port 3000; do not
publish the application port on the host. Keep the existing root and `www` portfolio DNS records.

Store production values in ignored `deploy/.env.local` and the tunnel token in ignored
`deploy/cloudflared-token`. The token is a secret file for `cloudflared`, not an application
environment variable. Startup requires a real mount at `/data`, resolves the database path inside
it, and requires `STREETLIGHT_TRUST_CLOUDFLARE=1`. It applies migrations without seeding before
starting Next.js.

| Variable | Production value or source |
|---|---|
| `STREETLIGHT_DATABASE_PATH` | `/data/streetlight.db`, supplied by the Dockerfile; migration and application use the same path |
| `PORT` | Container port 3000; reachable only within the Compose network |
| `STREETLIGHT_TRUST_CLOUDFLARE` | `1` in production; trust Cloudflare's client identity only behind the private tunnel origin |
| `STREETLIGHT_PYTHON` | `/opt/importer/bin/python`, supplied by the image |
| `WORKOS_API_KEY`, `WORKOS_CLIENT_ID` | Separate WorkOS production application values in ignored `deploy/.env.local` |
| `WORKOS_COOKIE_PASSWORD` | Separate random production cookie secret of at least 32 characters |
| `NEXT_PUBLIC_WORKOS_REDIRECT_URI` | `https://streetlight.bentheurich.com/auth/callback`; set for the image build and runtime, then rebuild if it changes |
| `GOOGLE_MAPS_BROWSER_API_KEY` | Browser key restricted to `https://streetlight.bentheurich.com/*` and the Maps JavaScript / Places API (New) APIs |
| `GOOGLE_MAPS_SERVER_API_KEY` | Separate server-only key restricted to the Geocoding API |

Do not put secrets into Docker build arguments or copy local `.env` files into the image.
Set the founder organization mapping only during explicitly approved initial data preparation;
normal production startup does not run `db:seed`.

WorkOS production is configured for invite-only email/password with public and social signup
disabled. Its callback, sign-in endpoint, and logout URI use the public Streetlight hostname.
The callback passes `NEXT_PUBLIC_WORKOS_REDIRECT_URI` as AuthKit's `baseURL` so successful
authentication returns to the public origin instead of Docker's `0.0.0.0:3000` bind address.
The approved branding is copied from staging. The fresh `Test church 1` workspace maps to
production organization `org_01M1WC3YPD0KAT892XZQP33V9P`; Ben accepted its first invitation.
Keep this production organization separate from local staging and seed data.

Ben approved 25 daily and 5 per-minute Geocoding requests on September 6, plus a $5 monthly
Streetlight Google Cloud project budget. Alert thresholds are actual spend at 50%, 90%, and 100%,
and forecast spend at 100%, sent to `bentheurich@gmail.com`. The budget alerts do not cap charges.
The v3 quota overrides and project-only budget were saved and verified in `streetlight-503712`.
The budget includes all Streetlight services and excludes other projects on the billing account.
Ben also approved zero daily requests for the four unused v4 methods. Those overrides are saved.
Both production keys are configured with the restrictions in the table above. The live onboarding
lookup succeeded, and Google's metrics show one request for `Streetlight pilot geocoding server`.
The approved server-key IP restriction exception now applies to `gb-dev`'s dynamic home egress.
Cloudflare Tunnel carries incoming traffic and does not supply a static outbound IP for Google
requests. The Geocoding API restriction, server-only storage, and approved provider quotas remain
required.

The public form permits five attempts per IP per fixed UTC hour through Cloudflare Tunnel. It
trusts only validated `CF-Connecting-IP`, ignores `X-Real-IP` and `X-Forwarded-For`, and returns `429`
with `Retry-After` above the limit. Missing or malformed trusted identity returns `503`. Keep
`STREETLIGHT_TRUST_CLOUDFLARE` unset in local previews. Deployed verification must prove that
client-supplied identity headers cannot bypass the limit.

Use [DEPLOYMENT.md](DEPLOYMENT.md) for routine operations and
[Phase 12 deployment and recovery](docs/PHASE_12_DEPLOYMENT_REVIEW.md) for provider setup and
verification history. Pilot data exists only on `gb-dev`;
the manual recovery commands do not provide a scheduled or off-machine backup.
