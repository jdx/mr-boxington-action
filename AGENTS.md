# Agent guide

## Releases

Never tag, publish or change the version in `package.json` by hand. `start-release.yml` cuts `release/<version>` from the newest commit on `main` that passed its checks, daily if a release is due (`communique.toml`) or by hand, and starts `release.yml` on `main`. That tests exactly this commit, writes the notes, has the changes reviewed, waits for the maintainer in the environment `release`, publishes, moves the major tag, and merges the release back with a merge commit.

- The version comes from the commits since the last tag. `feat`, `fix`, `perf`, `revert`, `security` and every breaking change (`!` in the title or a `BREAKING CHANGE:` footer) call for a release, other types don't. The daily run only starts one for a `feat` or `fix`.
- Other pull requests can merge meanwhile. They go into the next release.
- Never squash or rebase a release pull request, never force-push its branch, and never merge it by hand: the tag has to stay in `main`'s history.
- If a check of the release fails, fix it on `main` and start the release again once the checks have passed there, with `replace` if the checks of its pull request had passed. If the version changes by that, close the old release pull request first. If publishing stops halfway, repeat the failed jobs of that run.
- In `ci.yml`, use the action as `./`, not as `$/`, which would test `main` instead of the release commit.
- `release.yml` starts `ci.yml` from a `workflow_dispatch` run, so a job there that has to save a cache needs `save-on-workflow-dispatch: true`.

## Replies about fixes

When you reply to someone about a fix for a problem they reported, end the reply with this text, above any AI disclosure: "If this works for you, a 👍 is all we need. No need to write up what you tested or how the fix works. If something's still broken or you need something else, say so in the first line, and put any supporting detail in a `<details>` block." Don't list what you haven't tested unless the maintainer needs that person to check it.
