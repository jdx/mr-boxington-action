# Releasing

Releases run with [communique](https://communique.jdx.dev/guide/release-branches)
from a branch of their own. Nobody updates the package version or moves the major
tag by hand.

## Flow

1. `.github/workflows/start-release.yml` runs every day. If the last release is two
   days old and a `fix` or `feat` is pending, it takes the newest commit on `main`
   that passed its checks, works out the version from the commit titles, writes it
   to `package.json` and `package-lock.json`, adds the section to `CHANGELOG.md`,
   and pushes this as `release/<version>` with a pull request. By hand, a release
   starts whenever there is something to release.
2. It starts `.github/workflows/release.yml`, which runs on `main`. That runs CI
   on exactly the release commit, including the check that `dist` belongs to the
   source.
3. Claude writes the release notes, and reviews the changes since the last release
   for obvious malware. The review only informs.
4. The run waits until the maintainer confirms the commit, in the environment
   `release`.
5. It creates the version tag and the GitHub release. After that it moves the major
   tag (for example, `v1`) to the newest release.
6. The branch is merged back into `main` with a merge commit, so that the tag stays
   in its history. Never squash, rebase or merge that pull request by hand.

To see the next version without starting a release:

```sh
gh workflow run start-release.yml -f dry-run=true
```

## If something fails

- A check of the release commit: fix it on `main`, and start the release again once
  the checks have passed there. Use `replace` if only the release run failed, and not
  the checks of the pull request. If the version changes by that, close the old
  release pull request first.
- Anything after the confirmation: repeat the failed jobs of the run. It finishes
  what is missing.
- GitHub refuses the version's tag, which can happen if workflow files on `main` have
  changed since the release was cut: nothing is published then, and repeating doesn't
  help. Start the release again with `replace` once the newest commit on `main` has
  passed its checks.
- A conflict while merging back: resolve it on the release branch with a merge of
  `main`, and start `release.yml` again for the branch.

## Repository setup

- A label `release`.
- The variable `OCTROI_URL`, the environment `octroi` limited to `main`, and rules
  for this repository in [octroi](https://github.com/jdx/octroi). It gives the
  jobs that start a release and merge it back a token each, because what the
  workflow `GITHUB_TOKEN` pushes starts no CI. Publishing uses `GITHUB_TOKEN`.
- The repository variables `ANTHROPIC_FEDERATION_RULE_ID` and
  `ANTHROPIC_ORGANIZATION_ID`, which sign communique in to Claude through GitHub
  OIDC. Only `release.yml` on `main` is accepted.
- The environment `release`, limited to `main`, with the release site's rule.
- Merge commits allowed for pull requests.
- Immutable releases, so that published tags can't be rewritten. The major tag has
  no release of its own, so it can still move.
