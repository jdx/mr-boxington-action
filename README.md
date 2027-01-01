# mr-boxington-action

Set up [mr boxington](https://github.com/jdx/mr-boxington) and use its local
store directly or back it with GitHub Actions cache, an mbx-compatible server, or an S3
bucket. When
`version` is omitted, the action uses `mbx` from `PATH` and downloads the latest
release only when it is absent. Setting `version` always installs that release.

## Local filesystem

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: jdx/mr-boxington-action@v1
    with:
      backend: local
  - run: mbx test --workspace
```

The local backend installs or reuses mbx and leaves its store on the filesystem without
configuring a remote transport or an upload/download phase. This is useful on
persistent runners and with volume actions that mount mbx's cache directory.

### Cache volumes

A cache volume mounted over mbx's cache directory, such as Namespace's
`nscloud-cache-action` with `path: ~/.cache/mbx`, can reach a job brand new and
empty, and that job would compile everything from scratch. The local backend
fills such a volume from the GitHub Actions cache instead:

```yaml
steps:
  - uses: actions/checkout@v7
  # A step that mounts a cache volume at ~/.cache/mbx goes here.
  - uses: jdx/mr-boxington-action@v1
    with:
      backend: local
  - run: mbx test --workspace
```

This happens only when all of these hold as the action starts:

- mbx's cache directory (`MBX_CACHE_DIR`, by default `~/.cache/mbx` on Linux;
  `mbx cache dir` prints its `actions` subdirectory) is on a different
  filesystem from the home directory, or is itself a symbolic link. When the
  directory does not exist yet, the filesystem of its nearest existing parent
  is checked instead.
- That directory is absent or holds no file. Directories alone do not count:
  a new filesystem's `lost+found`, or what a job that failed before its build
  left behind. A directory the step cannot read is left alone.
- The step can reach the GitHub Actions cache. When it cannot, the action logs
  one line saying so and behaves as plain `local`.

The action then logs a line naming the directory, and the job runs like the
GitHub backend with `github-cache-mode: objects`, against the volume: it
restores a portable mbx objects bundle from the GitHub Actions cache (the
entry for the job's key, or else the newest entry its restore keys match),
imports it into the volume, removes the bundle, and sets
`MBX_CACHE_EXPORT_GROUP` for the build. After a successful job, the post step
exports the objects the job's `mbx` commands used and saves them under the
GitHub backend's save rules: pushes to the default branch save, pull requests
and other events save only with the `save-on-*` inputs, and fork pull requests
never save. The exported bundle is removed from the volume afterwards, whether
or not it was saved. `github-cache-mode` is ignored here, and no other mbx
setting is changed.

The entry's key follows the GitHub backend's scheme (`cache-key`,
`cache-key-suffix`, `restore-keys`, `cache-generation` and `toolchain` apply),
with three differences. A generated key's generation carries `-volume`, so
these entries never mix with those of a `backend: github` job; a `cache-key`
is used as it is written, so do not give one job of each kind the same one. The key names the job (its ID
in the workflow, after the toolchain), so a build job and a test job each save
their own entry; a job with no entry of its own restores the newest one another
job saved with the same compiler. And without `cache-key` the key ends in a
digest of the workspace's Cargo manifests, lock file, Cargo and toolchain
configuration and build environment instead of the commit. An entry is
therefore saved once per job and set of dependencies, and a job that restores
it exactly saves nothing. Matrix legs of one job on the same platform share an
entry; give legs that build different things a different `cache-key-suffix`.
When a job builds with a toolchain other than the default, name it in
`toolchain` so its entry is not offered to jobs on another compiler. The
`working-directory` input names the workspace the digest is read from.

The fallback never fails a job that plain `local` would pass. A failure
before the restore leaves the job as plain `local`, with a warning. A failed
restore or `mbx cache import`, or a failure in the post step's export, save or
cleanup, is a warning too, and the build goes on from whatever is in the
store.

A job whose volume already holds a file never touches the GitHub Actions
cache. To leave an empty volume empty, set `empty-volume-fallback: false`.

Three limits follow from this:

- The first entry for a job and a set of dependencies is saved only by a job that itself
  started on an empty volume and is allowed to save, which by default means a
  push to the default branch. Jobs whose volume is already warm never upload
  anything, so until such a job runs, an empty volume finds nothing to
  restore.
- A runner whose mbx cache directory is on another filesystem than the home
  directory for any other reason, such as a second disk or a tmpfs, gets the
  fallback too whenever that directory starts empty. Set
  `empty-volume-fallback: false` on such runners to keep plain `local`.
- A volume smaller than mbx's minimum free space (`gc.min_free_size`, 10% of
  the disk and at least 5 GiB) always counts as short of space, so mbx's
  automatic cleanup removes what a build just stored and the post step has
  nothing to export; it warns and saves no entry. Use a larger volume, or set
  `MBX_GC_MIN_FREE_SIZE` for the job.

## GitHub Actions cache

```yaml
permissions:
  contents: read

steps:
  - uses: actions/checkout@v7
  - uses: jdx/mr-boxington-action@v1
  - run: mbx test --workspace
```

The default backend restores Cargo's pruned target directory and registry from
the previous compatible build on every run, so a job that changes a few files
recompiles only those crates. It saves a new immutable entry for pushes to the
repository's default branch. Pull requests and other branches are
restore-only unless opted in below, and fork pull requests are always
restore-only.

The action disables mbx-managed target views so it can transport the in-place
`target` tree without also transporting mbx's object cache.

A fresh checkout gives every workspace crate new timestamps, so Cargo rebuilds
them all. To make that rebuild incremental, the action points `MBX_CACHE_DIR`
at a directory inside the cached tool directory under `RUNNER_TEMP` and sets
`MBX_EAGER_INCREMENTAL=1`, so workspace crates keep rustc's incremental state
from their first compilation. Link caching follows `cache-links` as in the
other modes, since mbx keeps a binary crate's incremental state only while its
link is cached. mbx's automatic collection is off for that directory
(`MBX_GC_AUTO=0`). Before saving, the post step runs `mbx gc` once, with state
no job has used for a week dropped (`MBX_GC_INCREMENTAL_MAX_AGE=7d`), and then
removes everything in the directory except the incremental state, so the entry
carries no object store. A dependency or toolchain update gives a crate new
state, and the old state stays in the entry until that week has passed.
The saved entry is larger, and a job that starts without that state is
somewhat slower while it records it; jobs that restore it rebuild workspace
crates incrementally.

The incremental state is saved as a cache entry of its own, under the cache key
followed by `-incremental-` and the commit, because it is a large part of the
payload, a job that compiles no workspace crate never reads it, and it has to
stay fresh while the large entry does not (see
[how often the cache is saved](#how-often-the-cache-is-saved)). Jobs restore
the newest such entry unless [selective restore](#selective-restore) predicts
no workspace rebuild. A saving job can skip that entry only on an exact
dependency hit and leaves the saved state untouched. When needed, its download starts
once the large entry's archive is downloaded, while that archive extracts, and
goes to memory when it fits there. GitHub evicts entries separately, and fewer
jobs read this one. When it is missing, the workspace
crates a job compiles are compiled from scratch and nothing else changes.
Entries saved by earlier versions of the action hold the state inside the large
entry, or under the cache key followed by `-incremental`, and are restored as
before, as is an entry whose key is too long to take the suffix within 512
characters. An earlier version restoring an entry saved by this one does not
find the state's entry, so its workspace crates compile from scratch.

Each of these variables is left as it is when the job already sets it. Setting
`MBX_CACHE_DIR` or `MBX_EAGER_INCREMENTAL` yourself turns off carrying
incremental state, and link caching then stays off in this mode.

To leave incremental state out altogether, set `incremental: false`:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    incremental: false
```

Workspace crates then compile without incremental state, the action saves no
`-incremental` entry, and link caching stays off in this mode. mbx keeps
incremental state by itself in CI, so the action sets `MBX_EAGER_INCREMENTAL=0`
and `MBX_SHARED_INCREMENTAL=0` unless the job set them. Entries get smaller, and
a job that compiles a workspace crate compiles it from scratch. The input
applies to every backend.

The post step removes final products and unrelated Cargo state
before saving, while retaining fingerprints, dependencies, build-script state,
and the registry. Full mbx executables used by build-script shims, including
legacy hard-linked copies, are omitted from transport and rehydrated from the
installed mbx after restore; tiny launchers and Cargo freshness timestamps
remain intact. When `version` pins an exact release, the archive also carries
one mbx executable so later warm jobs avoid a separate release download.

Cargo builds a crate into a new directory whenever its version, its features
or one of its dependencies changes, and leaves the directory it built before.
The post step keeps artifacts by package name, so those older build units
stay in the entry after a dependency update. mbx 2.0 and later removes them
from a target directory by itself, judging each unit by when a build last
read it, and a cache restore resets exactly that: every extracted file looks
read a moment ago. So the entry records each unit's last use in
`target/.mbx-unit-use.json`. In a job that restored the cache, the post step
gives the units the job's builds did not use that recorded time back, and
then lets the `mbx gc` it already runs judge the target directory. mbx
removes a unit once a newer build of the same crate has replaced it and no
job has used it for about eight days, an older build of an executable after
about two days, and any unit no job has used for a month
(`MBX_TARGET_MAX_AGE`, `MBX_TARGET_MAX_EXECUTABLE_BUILDS`). The log line `This
job did not use N of the M build units in the target directory` says how many
are waiting. This happens on Linux runners, after the post step has checked
that reading a restored file moves its access time. On macOS and Windows
runners, where that check fails, and with an mbx older than 2.0, the entry is
saved as before, and so is a target directory that already held files when
the job started.

On Linux the archive is compressed on every processor the runner has, where
`zstdmt` alone starts one worker per physical core; the archive it writes is
the same. The step's last line says how long it spent listing Cargo's
packages, preparing the cache, and archiving and uploading it.

The action also sets `MBX_SHARE_OUT_DIR=0` for the job, so build scripts write
their output inside `target/` where this payload carries it. With sharing on,
that output lives in mbx's cache directory, which the payload leaves behind,
and a job that restored `target/` recompiled every crate that includes
generated sources. A value the job sets for `MBX_SHARE_OUT_DIR` is kept.

The earlier `objects` payload is still available for workflows whose builds
must share across differing target directories or checkout layouts:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    github-cache-mode: objects
- run: mbx test --workspace
```

That mode imports the restored bundle before any build steps and exports the
deduplicated closure of every completed `mbx` command in the job afterward,
assigning a unique `MBX_CACHE_EXPORT_GROUP` automatically. Its entries are
smaller because they omit the Cargo registry, which Cargo then downloads again
inside the build; in paired measurements on GitHub-hosted runners it restored
and built a small edit roughly ten seconds slower than the `target` payload.

For disposable hosted runners, set `isolate-objects-cache: true` to keep the
live mbx store under `RUNNER_TEMP` and save only the external exported bundle.
After a valid bundle is exported, the action removes that isolated store before
`actions/cache` stages its upload archive. Leave this off on persistent runners
that rely on mbx's native warm store. Use one isolated objects-cache action
invocation per job; its stable bundle path keeps the cache version shared across
jobs and runs.

When the workflow has finished consuming the Cargo target, set
`clean-target-before-export: true` with isolated objects caching to remove this
workspace's managed target and learned incremental state before the bundle is
exported. This preserves the MBX action/object closure while freeing any
workspace data no longer needed by later steps. The input is opt-in because a
workflow may have later consumers of its target tree; it requires
`isolate-objects-cache: true` and runs only for eligible cache misses.

From mbx 1.12.0 the bundle is a directory instead of a tar. `actions/cache`
archives whatever path it is given, so a tar meant every byte was written twice
on restore: once when the cache action unpacked its own archive, and again when
the importer unpacked the tar inside it. The importer now reads the restored
tree in place. On a warm restore of a 4,071-object closure this took
`mbx cache import` from 6.5s to 2.0s, against roughly 1.3s more spent inside
the cache action's own restore, which handles many files less quickly than one
archive. Earlier mbx versions keep the tar form. The two use separate cache
keys, so the first job after an mbx version crosses 1.12.0 restores cold.

On GitHub-hosted runners, `objects` mode sets `MBX_GC_AUTO=0` for the job unless
that environment variable is already set. This prevents mbx's local disk budget
from immediately evicting a large restored bundle. The cache can grow during
the job; set `MBX_GC_AUTO=1` in the job's environment to keep automatic cleanup.
Self-hosted and unrecognized runners retain their existing GC policy. For a
disposable self-hosted runner, set `MBX_GC_AUTO=0` in the job's environment to
opt into the same behavior.

The generated cache key includes the identity of the `rustc` on `PATH`
(a hash of `rustc -vV`, the same identity Swatinem/rust-cache keys on). mbx
keys every cached compilation on the compiler, so a store built by one
toolchain matches nothing under another; scoping the key keeps each toolchain
on its own cache instead of restoring one that can no longer produce hits—
which otherwise happens whenever a runner image updates its preinstalled Rust.
Install your toolchain **before** this action so the key sees the compiler the
build will use; without a `rustc` on `PATH` the segment is the literal
`norust`.

A build that names its toolchain on its own command line is the one case the
probe cannot see: `mbx +1.91 check` compiles with 1.91 while `rustc` on `PATH`
still reports the default, so the 1.91 store lands under the default
toolchain's key and the two share an entry. Name it with `toolchain` and the
key follows it:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    toolchain: "1.91"
- run: mbx +1.91 check --workspace
```

`toolchain` scopes the cache key only — it neither installs the toolchain nor
selects it for the build.

On Linux, the action also enables mbx's native link cache. This avoids relinking
eligible test binaries and executables on a warm build. Set `cache-links: false`
to opt out, or `cache-links: true` to opt in explicitly on another supported
platform. The `target` payload keeps link caching off when the job sets
`MBX_CACHE_DIR` or `MBX_EAGER_INCREMENTAL` itself.

The action accepts a resolved version only when GitHub reports that release as
immutable and supplies an asset digest. Release metadata requests use
`GITHUB_TOKEN` when set and otherwise use the `github-token` input; either requires
`contents: read` permission.

Change `cache-generation` when a cache-format or policy change should start
fresh:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    version: 0.3.0
    cache-generation: v2
```

When the Cargo workspace is not at the checkout root, point `working-directory`
at it so the `target` payload caches that workspace's `target/` and prunes it
against its own `cargo metadata`:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    working-directory: rust
- run: mbx test --workspace
  working-directory: rust
```

`cache-key` and newline-separated `restore-keys` are available when the default
`${platform}-${architecture}-mbx-${generation}-${toolchain}-${revision}` layout
is not enough. `${revision}` is the [dependency digest](#how-often-the-cache-is-saved)
in the `target` payload and the commit in the `objects` payload. Use
`cache-key-suffix` to give parallel jobs distinct primary keys.

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    cache-key-suffix: ${{ matrix.job }}
```

For a generated `target` key with the default restore prefixes, the key ends
in `${suffix}:${dependency-digest}`. When dependencies change, a job looks for
its own previous target first. If there is none, it can still start from
another job's compatible target. An exact hit on the old layout is reused
without another upload. Job-specific fallback becomes available once a job
has saved a target with the new layout.

With explicit `restore-keys`, the `objects` payload or a key based on a commit,
the suffix still follows the complete key and restore prefixes are unchanged.
It accepts ASCII letters, numbers, periods, underscores, or hyphens, and the
final generated key must be at most 512 characters. `cache-key-suffix` cannot be
combined with `cache-key`; use `cache-key` alone when supplying the complete
primary key yourself.

### How often the cache is saved

GitHub keeps 10 GB of cache entries per repository and evicts the least
recently used ones beyond that. The `target` payload is several gigabytes per
operating system, so saving all of it on every push to the default branch
would fill that with a few pushes, and evict the repository's other caches. So
the large entry, which holds the `target` tree and Cargo's registry, is keyed on
a digest of what decides the dependency builds instead of the commit, and the
default branch saves it again only when the digest changes, as
Swatinem/rust-cache does. A run whose digest already has an entry restores it as
an exact hit and does not save it again.

The digest covers `Cargo.lock`, every `Cargo.toml` git tracks in the workspace
and its submodules, `.cargo/config` or `.cargo/config.toml`, `rust-toolchain`
or `rust-toolchain.toml` and `.mbx.toml` at the workspace root, and the job's
`RUST*`, `CARGO_*` and C toolchain variables (`CC`, `CFLAGS`, `AR`, `RANLIB`,
`RC` and the like, including their `CC_<target>`, `HOST_` and `TARGET_` forms)
as they are when the action runs. The toolchain is already part of the key.
When git cannot list the workspace's `Cargo.toml` files, the action warns and
keys that run on the commit instead. The log line that starts with `Keying the
cache on dependencies` names the files that went in.

The saved `target` tree then holds the workspace crates as they were when the
dependencies last changed, and Cargo rebuilds those that changed since. The
incremental state is what makes that rebuild short. A push to the default
branch can update it under the new commit even on an exact hit on the large
entry. mbx names a crate's state after
its compiler invocation, which the dependencies decide and the `target` tree
does not, so a job compiles a crate from the state of the previous push even
though the tree it restored is older. A push that compiled no workspace crate,
and whose collection dropped none of the state, saves nothing at all. Change
`cache-generation` to save a fresh `target` tree sooner.

Saving pull requests and dispatches use the same digest for the large entry, so
they save it only when their digest has no entry, and save their incremental
state under their own run. The `objects` payload and an explicit `cache-key`
are keyed as before.

### Saving beyond the default branch

By default each pull request restores the default branch's baseline and throws away what it compiled, so the next revision of that pull request compiles it again. Three inputs opt other trusted runs into saving:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    save-on-pull-request: true
    save-on-protected-branch: true
```

- `save-on-pull-request` saves successful `pull_request` runs whose head branch is in the same repository. GitHub scopes a pull request's cache entries to its merge ref (`refs/pull/<number>/merge`), so they are restored only by later runs of that pull request, never by the default branch, sibling pull requests, or other branches. Each saving run writes a new key. It restores the pull request's own latest entry when there is one, preferring one saved on the same base commit, and otherwise the base branch's latest entry, so `cache-hit` is `false` on these runs. That describes the `objects` payload; in the `target` payload the large entry follows the [dependency digest](#how-often-the-cache-is-saved), so a revision whose digest already has an entry restores it as an exact hit and saves only its incremental state, under its own run. Fork pull requests, `pull_request_target` runs, and the `closed` run of a merged pull request (which GitHub reports on the branch it merged into) never save.
- `save-on-protected-branch` saves successful pushes to any non-default branch that has branch protection or rulesets (`GITHUB_REF_PROTECTED`), the same rule mbx applies when it decides whether a run may write to a cache server. Later pushes to that branch and pull requests that target it restore those entries.
- `save-on-workflow-dispatch` saves successful `workflow_dispatch` runs; see [Inputs](#inputs).

Every saved entry counts against the repository's cache storage limit (10 GB by default), and GitHub evicts the least recently used entries once it is exceeded. Pull requests that save a large `target` tree on every revision can push the default branch's baseline out; deleting a pull request's entries when it closes with `gh cache delete --all --ref refs/pull/<number>/merge` keeps that in check.

A job whose `cache-mode` does not permit writes (`read` or `none`, set in the workflow or by GitHub's default for the trigger) never saves, whatever these inputs say.

An explicit `cache-key` is used as given, so saving pull requests and dispatches do not get a fresh key per run. With a constant `cache-key`, the second revision restores the first one's entry as an exact hit and skips its save. Give the key a per-run suffix and a matching restore prefix:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    save-on-pull-request: true
    cache-key: my-build-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}
    restore-keys: my-build-
```

To keep one workflow's entries apart from another's, changing `cache-generation` is simpler and keeps the generated keys.

The `cache-save-eligible` and `cache-save-reason` outputs say whether a run may attempt a save and why, for example `same-repository pull request` or `fork pull request`. An eligible run still skips the save after an exact cache hit or when the job produced nothing to cache.

## Remote cache

The `remote` backend points mbx at a cache server or an `s3://` bucket. With a
cache server and OIDC:

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v7
  - uses: jdx/mr-boxington-action@v1
    with:
      backend: remote
      remote-url: https://cache.example.com
      namespace: acme/backend
      oidc-audience: mbx-cache
  - run: mbx build --workspace --all-features
```

Or pass a secret bearer token:

```yaml
- uses: jdx/mr-boxington-action@v1
  with:
    backend: remote
    remote-url: https://cache.example.com
    namespace: acme/backend
    token: ${{ secrets.MBX_REMOTE_TOKEN }}
```

An S3 bucket authenticates with the `AWS_*` variables instead, which
`aws-actions/configure-aws-credentials` exports:

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v7
  - uses: aws-actions/configure-aws-credentials@v6
    with:
      role-to-assume: arn:aws:iam::123456789012:role/mbx-cache
      aws-region: us-east-1
  - uses: jdx/mr-boxington-action@v1
    with:
      backend: remote
      remote-url: s3://acme-build-cache/mbx
      namespace: acme/backend
  - run: mbx build --workspace --all-features
```

Each input the backend receives is exported as the matching `MBX_REMOTE_*`
variable. A setting without an input keeps the value an earlier step exported,
so a step that already configured mbx's remote needs no inputs repeated here:

```yaml
- run: |
    echo "MBX_REMOTE_URL=s3://acme-build-cache/mbx" >> "$GITHUB_ENV"
    echo "MBX_REMOTE_NAMESPACE=acme/backend" >> "$GITHUB_ENV"
- uses: jdx/mr-boxington-action@v1
  with:
    backend: remote
```

After exporting, the action runs `mbx doctor` and fails the step when mbx finds
no remote URL in its inputs, the environment, or mbx's user config file, or
when mbx rejects the configuration, for example a URL without a namespace. A
remote that is configured but cannot be reached only produces a warning.

mbx itself writes to the remote only from pushes to protected branches. Every
other run, including pull requests, tags, and releases, reads only, and a
`write-only` remote is left unused. The server or bucket policy must still
enforce its own authorization, and a release build that must not read from a
shared cache should not configure a remote at all.

`server` is an alias for `remote`, and `server-url` and `server-mode` are
aliases for `remote-url` and `remote-mode`.

## Inputs

| Input                       | Default               | Purpose                                                                        |
| --------------------------- | --------------------- | ------------------------------------------------------------------------------ |
| `backend`                   | `github`              | `local`, `github`, or `remote`                                                 |
| `version`                   |                       | mbx release version, or `latest`; when omitted, prefer `mbx` from `PATH`       |
| `github-token`              | `${{ github.token }}` | Token used when `GITHUB_TOKEN` is not exported                                 |
| `empty-volume-fallback`     | `true`                | `local` backend: fill an empty mounted cache volume from the GitHub Actions cache |
| `cache-generation`          | `v1`                  | Generated GitHub cache key generation                                          |
| `github-cache-mode`         | `target`              | GitHub payload: warm Cargo `target` tree or portable mbx `objects`             |
| `isolate-objects-cache`     | `false`               | Put GitHub `objects` mode in a private `RUNNER_TEMP` store and save its bundle |
| `clean-target-before-export` | `false`               | Remove the completed workspace target before exporting an isolated objects cache |
| `save-on-workflow-dispatch` | `false`               | Save after a successful trusted `workflow_dispatch` run                        |
| `save-on-pull-request`      | `false`               | Save after a successful same-repository pull request, scoped to it             |
| `save-on-protected-branch`  | `false`               | Save after a successful push to a protected non-default branch                 |
| `toolchain`                 |                       | Toolchain the build names, such as `1.91` or `+1.91`; the cache key follows it |
| `working-directory`         | `.`                   | Cargo workspace whose `target/` the `target` payload caches                    |
| `incremental`               | `true`                | Keep rustc's incremental state for workspace crates                            |
| `cache-links`               | `auto`                | Cache native links; automatically enabled on Linux                             |
| `compiler-warm`             | `true`                | Linux only: read the Rust toolchain into memory while the cache restores       |
| `raise-dirty-page-limits`   | `true`                | GitHub-hosted Linux only: let writes outpace the disk while the job runs       |
| `restore-source-times`      | `true`                | `target` mode: give unchanged tracked files their saved modification times     |
| `selective-restore`         | `true`                | `target` mode on Linux: skip restoring files the build writes again or ignores |
| `restore-generated-files`   | `true`                | `target` mode: put back files a build script generated beside its sources      |
| `cache-key`                 | generated             | Complete GitHub cache primary key                                              |
| `cache-key-suffix`          |                       | Job label for generated keys. Target restores prefer the same job             |
| `restore-keys`              | generated             | Newline-separated GitHub restore prefixes                                      |
| `remote-url`                |                       | Cache server URL or `s3://` bucket; keeps `MBX_REMOTE_URL` when omitted        |
| `namespace`                 |                       | Remote namespace; keeps `MBX_REMOTE_NAMESPACE` when omitted                    |
| `oidc-audience`             |                       | OIDC audience for a cache server                                               |
| `token`                     |                       | Secret bearer token for a cache server                                         |
| `token-file`                |                       | Bearer-token file for a cache server                                           |
| `remote-mode`               |                       | Remote mode; keeps `MBX_REMOTE_MODE` when omitted, and mbx defaults to `read-write` |

`save-on-workflow-dispatch` is intended for explicitly trusted cache-seeding
and benchmark workflows. It does not affect pull requests or pushes, which
follow `save-on-pull-request` and `save-on-protected-branch`. Pair it with a new
`cache-generation` when an mbx upgrade changes cache behavior. Each saving
dispatch restores the latest compatible cache and writes its learned state to
a new immutable key for the next dispatch.

`compiler-warm` makes a Linux job with the GitHub backend read the parts of the
Rust toolchain that mbx recorded as used by an earlier build into memory, in the
background, while the cache restores, so the first compile does not wait on a
cold disk. The recorded page map travels in its own small cache entry, which
follows the same save policy as the main one. It is on by default and does
nothing when no map exists yet, when `rustc` is not found, or when mbx's cache
directory is not known (`objects` mode needs `MBX_CACHE_DIR`; isolated stores
are skipped); set it to `false` to turn it off.

`raise-dirty-page-limits` makes the action, on GitHub-hosted Linux runners,
raise the kernel's dirty-page limits (`vm.dirty_background_ratio` to 50 and
`vm.dirty_ratio` to 80) for the rest of the job, so restoring the cache and the
build's writes are not held to the disk's write speed. With the runner's
defaults the kernel makes writers wait once about a gigabyte of written data is
waiting to reach the disk. It runs with every backend, never lowers a value
that is already higher, leaves byte limits someone configured alone, and does
not restore the old values afterwards. It does nothing on self-hosted runners,
macOS or Windows, and only logs a line when the runner does not allow the
change; set it to `false` to keep the runner's values.

`restore-source-times` keeps Cargo from rebuilding workspace crates whose
sources have not changed. A fresh checkout gives every file a new modification
time, and Cargo treats a source file newer than its last build as changed, so
without this every workspace crate is rebuilt in every job even when the
restored cache holds its outputs. In the default `target` mode the action
compares every git-tracked file in the repository with what the saving job
recorded: a file or directory whose content is the same gets the modification
time it had in that job, and every other tracked file and directory gets a time
later than anything in the restored cache. When a tracked file has been deleted,
the tracked files beside it get the later time too, so a build script that
watches its whole package runs again. When the job saves the cache, the action
records the times for the next job, leaving out any file that changed after the
job started.

The action does this work before it restores the cache, while the disk is idle;
right after a large restore the same work can take ten seconds or more on a
GitHub-hosted runner. To do so it saves the recorded times a second time, as a
small cache entry of their own under the cache key followed by `-source-times`,
and restores that entry first. After the cache is restored it checks that the
restored target directory holds the same recorded times and that no tracked path
changed in the meantime; a path that did is read again. When the small entry is
missing, or holds other times than the restored cache, the action sets the times
after the restore, which gives the same result more slowly. The small entry
counts toward the repository's cache storage and adds one cache lookup to each
job.

The action leaves modification times alone, and logs why, when the checkout is
not a git repository, when `git` is not on `PATH`, or when the target directory
already held files before the cache was restored, as it does in a workspace
that a self-hosted runner keeps between jobs. Because the times of tracked files
change, the action refreshes git's index after setting them so `git status` and
`git diff` stay fast and correct. Reading every tracked file takes time in
proportion to the size of the repository. Set the input to `false` to turn it
off.

Files git does not track are never touched and never get a saved time, so the
action cannot tell whether one of them changed. Anything built from such a file
is therefore rebuilt in every job, as it was before. When the job saves the
cache, the action reads from the target directory what each crate and build
script was built from, and records no time for the tracked sources of:

- a crate that also read a file in the repository that git does not track, such
  as an `include_str!` of a generated file;
- a build script that asks Cargo to watch a path that is not tracked, or a
  directory that holds an untracked file;
- a build script that prints no `cargo::rerun-if-changed` or
  `cargo::rerun-if-env-changed` line, which makes Cargo watch its whole package,
  when the package holds an untracked file that git does not ignore.

The save step logs how many files this applied to. A build script or procedural
macro that reads a file without telling Cargo about it behaves as it does in a
local build: Cargo does not run it again when only that file changes.

### Selective restore

`selective-restore` makes a job that only restores the cache, such as a pull
request's, restore less of it. Most of a saved target directory is not used by
such a job: the build writes the libraries and executables of every crate it
compiles again, and never opens the incremental state of the crates it does not
compile. On a GitHub-hosted runner, writing those files to disk first is most of
what the restore takes.

When a job saves the cache, the action records beside the saved source times
which tracked files each workspace crate and build script was built from, which
crates depend on which, and the files each one wrote. A job that will not save
the cache has, by the time it restores, compared its checkout with the saved
times, so it knows which files changed. It leaves out of the restore:

- the libraries, executables and dynamic libraries of the crates built from a
  changed file, and of every crate that depends on one of them, together with
  the fingerprint Cargo keeps for each of those crates;
- mbx's incremental state for the workspace crates that will not be compiled.

When the plan predicts no workspace rebuild, the job skips the separate
incremental download. A saving job always restores the complete target. It can
skip the separate entry only when the generated dependency key, saved source
times and restored target all match the plan, and the plan knows every
crate named in the recorded state. In that case it also skips the
incremental upload, so an unexpected compilation cannot replace a complete
entry with just the state of the crates it built. A fallback hit still brings
back the state for the next save.

The log line that starts with `Selective restore:` says how many files and how
much data were left out. Crates from registries, build scripts' executables and
what build scripts generated are always restored.

Incremental state is matched to crates by crate name. A path dependency built
from files Git does not track, such as a crate in a submodule, is not one of the
crates the action knows about, and when it shares its name with a workspace
crate that will not be compiled its state is left out too. Every build script
has the same crate name, so this includes such a dependency's build script.

A wrong guess costs build time and nothing else. Cargo builds a crate that has
no fingerprint the way it builds one for the first time, whichever of its files
are there, and rustc compiles a crate with no incremental state from scratch.
The job has to build what it uses, though: a step that runs an executable
straight from the restored target directory, without a Cargo command that
builds it first, does not find the executable of a crate that changed.

Deleting a file can give its neighbors and the package manifest fresh times
so Cargo notices the deletion. If their contents still match the saved
digests, those times alone do not invalidate the plan. Crates that read or
watch the affected paths are still marked for rebuilding.

The whole cache is restored, as it is with the input off:

- when a `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` or
  `.cargo/config.toml` changed;
- when the cache was saved by a version of the action that recorded no plan, or
  by a Cargo that keeps the fingerprints of all crates in one `.fingerprint`
  directory, as older releases do (Cargo 1.95 does, Cargo 1.100 does not);
- when the small cache entry that holds the plan is gone while the cache itself
  is still there, because GitHub evicted it or saving it failed. A later job
  that saves caches and finds this one under its exact key saves the source
  times again but no plan, so that cache is restored whole for as long as it is
  used;
- when `restore-source-times` is off or could not set the times before the
  restore, which includes a runner that kept its target directory from an
  earlier job;
- when a restore-only job cannot use GNU tar to skip individual files;
- when the restore fails, stops part way, or brings back another cache than the
  one the plan was recorded for. The action then restores the cache a second
  time without leaving anything out and logs a warning. A selective restore
  never fails a job that a whole restore would not.

It applies on Linux only. On macOS and Windows every job restores the whole
cache and no plan is recorded, whatever the input says. Set the input to `false`
to always restore the whole cache on Linux too.

### Generated files

`restore-generated-files` covers a build script that generates a file beside its
sources, in a path git ignores, and asks Cargo to watch it with
`cargo::rerun-if-changed`. A fresh checkout does not have that file, so Cargo
runs the script in every job and then compiles the package and everything that
depends on it, whatever was cached.

When a job saves the cache, the action saves such a file beside the saved source
times if the file was written while exactly one build script that watches it was
running, git ignores it, no compiled crate read it directly, and it is a regular
file of at most 16 MiB (64 files and 64 MiB in all). The next job puts the file
back when its checkout does not have it, and gives it and the directories the
script wrote into a time from before the script ran, so Cargo finds the script
up to date. The log line that starts with `Generated files:` says how many were
put back.

The build then uses the file as it was when the cache was saved. For a script
that would generate the same file again this changes nothing but the time. For a
script whose output depends on something Cargo is not told about, such as a
download, the file stays as old as the cache until the cache key changes, much
as a local tree keeps the file it has. A file that is already there is never
replaced: if it differs from the saved one it counts as changed and the script
runs. The files are stored in the GitHub cache, so do not let a build script
write secrets into one. Set the input to `false` to have such scripts run in
every job.

## Outputs

- `mbx-version` — installed version.
- `cache-hit` — `true` for an exact GitHub cache-key match. In the `target` payload the key follows the dependency digest, so `true` says the dependencies match, not the commit.
- `cache-primary-key` — key used by the GitHub backend.
- `cache-save-eligible` — `true` when the GitHub backend may attempt a save after a successful job.
- `cache-save-reason` — why the GitHub backend may or may not save.
- `volume-fallback` — `true` when the local backend found mbx's cache directory on an empty mounted volume and used the GitHub Actions cache for it (see [Cache volumes](#cache-volumes)), otherwise `false`. The `cache-*` outputs are set in such a job as in the GitHub backend's `objects` mode.

## License

[MIT](LICENSE)
