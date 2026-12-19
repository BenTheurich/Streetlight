# Import file index, December 19, 2026

Reading Overture's file index before each import cut a four-mile import on `gb-dev` from 1,090
seconds to between 72 and 105 seconds, with identical output. The unchanged importer's run exceeded
the application's 15-minute import limit, so that region could not have been saved in production.

These are single runs for one region and one release on one day. They show where the time goes. They
do not establish a typical import time.

## Change

The importer queried each dataset with a pattern that matches every file in the release:
512 building files, 128 road files, 64 address files, and 32 land-use files in `2026-12-16.0`.
DuckDB opened each file to learn that most held nothing for the region.

Each release also publishes `collections.parquet`, a 150 KB index that lists every data file with
its bounding box. The importer now reads it once per import and queries only the files whose box
touches the region. For the test region that is one building file, one road file, one address
file, and four land-use files. [ENVIRONMENTS.md](../../ENVIRONMENTS.md#overture-releases) describes
when an import falls back to reading a whole dataset.

Release selection, the SQL projections and filters, matching, the output format, and the FEMA
download are unchanged. The four datasets are still queried one after another.

## Measurements

Every run imported the same four-mile circular region around a pilot church in southern California
from release `2026-12-16.0`: 18,728 roads, 48,080 addresses, 48,699 buildings, 18 apartment areas,
and 42,514 FEMA structures. Times cover the whole importer process, from start to JSON output.

### Production host

Each run used a new disposable container from the deployed image (`fbac086`) on `gb-dev`, with a
6 GB memory cap and no data volume, secrets, or tunnel. The application was idle.

| Order | Importer | Total | Overture downloads | Buildings query | Peak memory |
|---:|---|---:|---:|---:|---:|
| 1 | File index | 105 s | 82 s | 17 s | 820 MB |
| 2 | Unchanged | 1,090 s | 1,066 s | 740 s | 1,841 MB |
| 3 | File index | 72 s | 48 s | 6 s | 828 MB |

The image predates this change, so the file-index runs on the host used a wrapper that rewrites the
deployed importer's queries. The wrapper selects the same files as this change but is not the same
code.

### Development laptop

The runs are listed in the order they were made.

| Importer | Total | Overture downloads |
|---|---:|---:|
| Unchanged | 236 s | 198 s |
| File index, wrapper | 81 s | 45 s |
| Unchanged | 291 s | 250 s |
| File index, this change | 65 s | 28 s |

With the index, the FEMA download of about 40 seconds overlaps the Overture queries and is now a
large share of the total. Release selection took 14 to 32 seconds in every run and is unchanged.

## Output comparison

Each payload was hashed after removing `completedAt`. The three host payloads share one hash, and
the four laptop payloads share one hash, each with 21,145 street sections. Host and laptop hashes
were computed by different serializers and were not compared with each other.

## Evidence gaps

- One region, one release, and one day. Upstream response times varied: the two unchanged laptop
  runs differ by 54 seconds, and the two host file-index runs by 33 seconds.
- Only one unchanged run was made on the host. After deployment at `85debcd`, this change ran there
  once in a disposable container from the deployed image: 120 seconds for the same region, with
  21,145 street sections and no fallback warning. Its payload was not hashed.
- The output is identical only while Overture's index lists every file with a correct bounding box.
  That held for this region. No run compared a region at the edge of a file's box.
- The fallback to whole datasets is covered by unit tests with a stand-in connection. It has not
  been triggered against the live source.
- No import has run from the application through save with the new importer.
- Running the four dataset queries at once took 68 and 65 seconds in two further laptop runs, about
  15 seconds less than the wrapper alone. It was left out because it is expected to raise peak
  memory, which was not measured for that variant.

Raw payloads, timing records, and the wrapper scripts are not committed. They sit in a local working
folder beside a copy of pilot data that must stay out of the repository.
