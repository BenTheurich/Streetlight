# Overture release validation, December 15, 2026

Streetlight no longer pins an Overture release. Each import selects the newest release that passes
the [compatibility checks](../../ENVIRONMENTS.md#overture-releases), which currently means
`2026-11-18.0`, schema 2.0.0. All five fixed public holdouts remain `usable_with_warnings` on that
release. The classification thresholds in [PRODUCT.md](../../PRODUCT.md) did not change.

Five separate checks support this note:

| Check | Importer | Network |
|---|---|---|
| Five-holdout benchmark | Copy of `696e295`, release overridden to November in memory | Live Overture; archived references |
| Current-code rerun of the five holdouts | `46d61cf`; importer unchanged since `c0749a9` | None; cached November and archived references |
| Five-area street refresh replay | Importer at `c0749a9`; merge code at `7323480` | None; cached older and November data |
| Ames one-mile import | Unmodified production CLI at `c0749a9`, which selected November itself | Live Overture and FEMA |
| Ames application replay | Captured output of that CLI run, not a new import | None for map data |

## Geographic benchmark on pinned November data

A local helper downloaded fresh November roads, addresses, buildings, and land use, then ran the
existing benchmark code. It reused the archived National Address Database (NAD) references and FEMA
structures. The [October results](2026-10-31-overture-release.md) are the comparison.

| Fixed holdout | Address assignment (October) | Roads represented | Correct road names | Segment-count accuracy | Severe outliers | Download and evaluation |
|---|---:|---:|---:|---:|---:|---:|
| Sacramento suburban | 94.89% (95.10%) | 100% | 98.89% | 93.70% | 5 / 270 | 451 s |
| Boston urban | 98.37% (98.16%) | 100% | 100% | 86.67% | 2 / 90 | 596 s |
| Austin residential | 96.17% (96.17%) | 100% | 94.44% | 98.20% | 0 / 167 | 431 s |
| Lehi newer development | 91.04% (91.04%) | 100% | 92.86% | 96.75% | 0 / 154 | 539 s |
| Ames small city | 94.10% (94.22%) | 100% | 96.77% | 100% | 0 / 113 | 413 s |

Road representation, road names, segment-count accuracy, and severe outliers match October in every
holdout. Two source changes are worth noting:

- Sacramento now also misses the 95% high-confidence address threshold. It assigns 1,820 of 1,918
  addresses, compared with 1,823 of 1,917 in October.
- Lehi has 148 buildings classified as residential, up from 75, and 57 of them match no road, up
  from 28. Its benchmark metrics did not change.

Times include the land-use download. Runs were limited to four DuckDB threads and 4 GB, and the
first pass ran two areas at once, so do not compare these times with October's. The first Ames
attempt ran out of memory while downloading buildings; a later run completed. A fresh October control
reproduced the archived metrics for Ames.

## Current importer on the cached November data

The same five holdouts were then run through the current `run_area` function at `46d61cf`, using the
November features downloaded above and the same archived NAD and FEMA inputs. Every field that
`run_area` reports matched the earlier November report in all five areas, including benchmark
metrics, import-quality counts, and building selection. All five remain `usable_with_warnings`.

The cached files record their release but predate the `schemaVersion` label that the current
benchmark requires. Disposable copies received `2.0.0` after the captured November catalog confirmed
that version for `2026-11-18.0`; no other value changed. Network access was blocked, so this rerun
does not test release selection, compatibility checks, or downloads.

## Street refresh replay

A local script used the merge code at `7323480` to refresh each holdout's saved streets from an older
public cache to November. The older files, written August 1, 2026, carry no release label, so this
is not a comparison between two named releases. Both sides were normalized by the current importer
without land use.

"Protected" means that a section is treated as tied to saved outreach. The first pass protected
every visible section inside the region at once. The second protected each saved section on its own,
including hidden ones.

| Fixed holdout | Protected together | Refreshed / kept as saved | Protected individually |
|---|---:|---:|---:|
| Sacramento suburban | 165 | 163 / 2 | 686 |
| Boston urban | 64 | 62 / 2 | 708 |
| Austin residential | 79 | 79 / 0 | 588 |
| Lehi newer development | 91 | 90 / 1 | 444 |
| Ames small city | 72 | 72 / 0 | 940 |
| Total | 471 | 466 / 5 | 3,366 |

No refresh in either pass stopped on a conflict, and every protected section kept its ID and exact
saved geometry. The replay also showed two limits:

- A section kept as saved also keeps its old home estimate, which may omit new addresses. In Boston,
  three numbered November addresses were missing after the refresh, and the region total was 346
  estimated homes instead of November's 347.
- In Sacramento, one kept section of Southside Avenue overlaps two new service roads for a combined
  61.7 meters. Both service roads are hidden and have no estimated homes.

## Live production CLI

The CLI ran once at the public Ames holdout center with a one-mile radius, twice the holdout's
radius. No application or database participated.

```powershell
python web/importer/overture_import.py --longitude -93.6319 --latitude 42.0308 --radius-miles 1
```

It exited 0 after 216 seconds, about 23 of them before it reported the selected release. The run was
limited to four logical CPUs, 3 GB, and below-normal priority. It exceeded the typical two-minute
target in `PRODUCT.md`; one constrained run does not establish normal production time.

The output contains 5,272 street segments, 3,928 estimated homes, 327 apartment sites, and 4,805 map
buildings, seven of them from FEMA. It reports these warnings:

- Address matching is 93.7%, below the 95% target (3,919 of 4,183 addresses).
- 109 residential building footprints could not be matched to a road.
- 33 populated road groups have no supported street name.
- 110 road groups have materially different address and residential-building counts.

## Application replay

A stand-in process returned the captured CLI output to the TypeScript code at `20906d0`, using a
disposable database and a synthetic church. The importer file and output hashes matched the live
run. Route handlers were called directly, without a web server or sign-in.

- The import job succeeded and saved all 5,272 segments, November release, and warnings in 0.6
  seconds. This is replay and save time only.
- Saving the same region again returned `saved` without another import.
- Two identical proposal requests returned the same fingerprint. Finalizing created five packets
  covering 181 estimated homes, and their download data named the November release.
- SQLite integrity passed with no foreign-key violations.

The real Python importer was also launched from TypeScript with its network blocked. It returned the
expected `transient` error.

## Evidence gaps

- The current importer was benchmarked only on cached November data, by calling `run_area` directly.
  The full benchmark command, with its own release selection and fresh downloads, was not run. The
  cached addresses contain no blank streets, so the rerun does not exercise the change that omits
  them from saved address lists.
- NAD and FEMA benchmark inputs were archived, and the separate FEMA building audit was not rerun.
- No live import ran from the application through save in one pass. The application replay also
  predates `b0ac19a` and `7323480`, which changed how refreshes preserve saved streets. The street
  refresh replay covers that merge code directly, without the application or a database.
- This note does not report a final `pnpm check`, a deployment, or a production import. It does not
  enable the weekly source check, which still needs Ben's approval.

## Upstream sources

The two release catalogs were captured on December 15, 2026. A local comparison that day found
identical column names and types in the October and November files for all four consumed datasets.

- [November 18 release catalog](https://stac.overturemaps.org/2026-11-18.0/catalog.json)
- [October 21 release catalog](https://stac.overturemaps.org/2026-10-21.0/catalog.json)
- [Schema v2.0.0, named by the November catalog](https://github.com/OvertureMaps/schema/releases/tag/overture-schema-v2.0.0)
- [November 18 source credits](https://github.com/OvertureMaps/docs/blob/3ffb8c60a7c1899e089dbc5bbaf3973b80c1d36a/docs/_generated_attribution.mdx),
  already linked from `/map-data.html`
- [November 18 release notes](https://docs.overturemaps.org/blog/2026/11/18/release-notes/)
- [October 21 release notes](https://docs.overturemaps.org/blog/2026/10/21/release-notes/)
- [Public release retention policy](https://docs.overturemaps.org/release-calendar/#data-retention-policy)

The catalogs and retention policy can change or expire. Raw reports, helpers, and logs stay
uncommitted under `tmp/november-public-holdouts/`, `tmp/current-holdouts/`, `tmp/refresh-replay/`,
`tmp/rolling-source-ames/`, and `tmp/hardened-ames/`.
