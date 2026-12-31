# Changelog

---
## [1.10.3](https://github.com/jdx/mr-boxington-action/compare/v1.10.2..v1.10.3) - 2026-12-31

### 📚 Documentation

- tell agents to end fix replies with a 👍 request (#155) by [@jdx](https://github.com/jdx) in [#155](https://github.com/jdx/mr-boxington-action/pull/155)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump jdx/mise-action from 5.6.0 to 5.6.1 (#152) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#152](https://github.com/jdx/mr-boxington-action/pull/152)
- **(release)** sign in to Claude without a stored API key (#162) by [@jdx](https://github.com/jdx) in [#162](https://github.com/jdx/mr-boxington-action/pull/162)
- clear the Vite and @actions/glob advisories (#154) by [@jdx](https://github.com/jdx) in [#154](https://github.com/jdx/mr-boxington-action/pull/154)
- restore the release label when updating a release PR (#156) by [@jdx](https://github.com/jdx) in [#156](https://github.com/jdx/mr-boxington-action/pull/156)
- send failure mails without a stored key (#163) by [@jdx](https://github.com/jdx) in [#163](https://github.com/jdx/mr-boxington-action/pull/163)
- update facteur to v0.1.0 (#164) by [@jdx](https://github.com/jdx) in [#164](https://github.com/jdx/mr-boxington-action/pull/164)

---
## [1.10.2](https://github.com/jdx/mr-boxington-action/compare/v1.10.1..v1.10.2) - 2026-12-19

### ⚙️ Miscellaneous Tasks

- replace jactionlint with arbitre (#148) by [@jdx](https://github.com/jdx) in [#148](https://github.com/jdx/mr-boxington-action/pull/148)
- use the hk arbitre builtin (#150) by [@jdx](https://github.com/jdx) in [#150](https://github.com/jdx/mr-boxington-action/pull/150)
- set minimum_release_age = "0s" for communique, hk, arbitre (#151) by [@jdx](https://github.com/jdx) in [#151](https://github.com/jdx/mr-boxington-action/pull/151)

---
## [1.10.1](https://github.com/jdx/mr-boxington-action/compare/v1.10.0..v1.10.1) - 2026-12-16

### ⚡ Performance

- **(cache)** download the incremental state while the target tree restores (#141) by [@jdx](https://github.com/jdx) in [#141](https://github.com/jdx/mr-boxington-action/pull/141)
- **(cache)** download the incremental state while the target tree extracts, in memory when it fits (#143) by [@jdx](https://github.com/jdx) in [#143](https://github.com/jdx/mr-boxington-action/pull/143)

---
## [1.10.0](https://github.com/jdx/mr-boxington-action/compare/v1.9.0..v1.10.0) - 2026-12-08

### 🚀 Features

- **(local)** fill an empty cache volume from the GitHub Actions cache (#137) by [@jdx](https://github.com/jdx) in [#137](https://github.com/jdx/mr-boxington-action/pull/137)

---
## [1.9.0](https://github.com/jdx/mr-boxington-action/compare/v1.8.1..v1.9.0) - 2026-12-07

### 🚀 Features

- **(cache)** add save-when and incremental inputs (#132) by [@jdx](https://github.com/jdx) in [#132](https://github.com/jdx/mr-boxington-action/pull/132)
- **(cache)** save the target tree only when dependencies change, and the incremental state on every push (#133) by [@jdx](https://github.com/jdx) in [#133](https://github.com/jdx/mr-boxington-action/pull/133)

### 🐛 Bug Fixes

- **(cache)** stop replaced crate builds accumulating in the target cache entry (#130) by [@jdx](https://github.com/jdx) in [#130](https://github.com/jdx/mr-boxington-action/pull/130)
- **(cache)** download an archive too large for /dev/shm straight to disk (#136) by [@jdx](https://github.com/jdx) in [#136](https://github.com/jdx/mr-boxington-action/pull/136)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump jdx/mise-action from 5.3.0 to 5.4.0 (#134) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#134](https://github.com/jdx/mr-boxington-action/pull/134)

---
## [1.8.1](https://github.com/jdx/mr-boxington-action/compare/v1.8.0..v1.8.1) - 2026-12-04

### 🐛 Bug Fixes

- **(target-cache)** stop recompiling optional dependencies after every restore (#127) by [@jdx](https://github.com/jdx) in [#127](https://github.com/jdx/mr-boxington-action/pull/127)

### ⚡ Performance

- **(restore)** skip downloading incremental state when nothing is rebuilt (#129) by [@jdx](https://github.com/jdx) in [#129](https://github.com/jdx/mr-boxington-action/pull/129)
- **(save)** compress the target cache on every processor of a Linux runner (#126) by [@jdx](https://github.com/jdx) in [#126](https://github.com/jdx/mr-boxington-action/pull/126)

---
## [1.8.0](https://github.com/jdx/mr-boxington-action/compare/v1.7.5..v1.8.0) - 2026-12-04

### 🚀 Features

- rebuild only changed workspace crates after a cache restore, and restore faster on Linux (#124) by [@jdx](https://github.com/jdx) in [#124](https://github.com/jdx/mr-boxington-action/pull/124)

---
## [1.7.5](https://github.com/jdx/mr-boxington-action/compare/v1.7.4..v1.7.5) - 2026-12-02

### 🐛 Bug Fixes

- **(target-cache)** stop recompiling crates that include build-script output (#119) by [@jdx](https://github.com/jdx) in [#119](https://github.com/jdx/mr-boxington-action/pull/119)
- stop the step idling for ten minutes after a failed cache download (#120) by [@jdx](https://github.com/jdx) in [#120](https://github.com/jdx/mr-boxington-action/pull/120)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump jdx/mise-action from 5.2.8 to 5.2.9 (#111) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#111](https://github.com/jdx/mr-boxington-action/pull/111)
- **(deps)** bump jdx/mise-action from 5.2.10 to 5.3.0 (#117) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#117](https://github.com/jdx/mr-boxington-action/pull/117)
- add GitHub Actions workflow lockfile (#116) by [@jdx](https://github.com/jdx) in [#116](https://github.com/jdx/mr-boxington-action/pull/116)
- load hk config from hk: modules and bump hk to 2.15.0 (#118) by [@jdx](https://github.com/jdx) in [#118](https://github.com/jdx/mr-boxington-action/pull/118)
- ignore unreachable minimatch escape() advisory in npm audit (#121) by [@jdx](https://github.com/jdx) in [#121](https://github.com/jdx/mr-boxington-action/pull/121)

---
## [1.7.4](https://github.com/jdx/mr-boxington-action/compare/v1.7.3..v1.7.4) - 2026-11-20

### 🐛 Bug Fixes

- **(target-cache)** save the target tree built by Cargo 1.100's per-unit layout (#110) by [@jdx](https://github.com/jdx) in [#110](https://github.com/jdx/mr-boxington-action/pull/110)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump jdx/mise-action from 5.2.2 to 5.2.3 (#95) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#95](https://github.com/jdx/mr-boxington-action/pull/95)
- **(deps)** bump jdx/mise-action from 5.2.4 to 5.2.6 (#103) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#103](https://github.com/jdx/mr-boxington-action/pull/103)
- ignore the minimatch advisory in the daily audit (#99) by [@jdx](https://github.com/jdx) in [#99](https://github.com/jdx/mr-boxington-action/pull/99)

---
## [1.7.3](https://github.com/jdx/mr-boxington-action/compare/v1.7.2..v1.7.3) - 2026-10-26

### ⚙️ Miscellaneous Tasks

- **(deps)** bump jdx/mise-action from 5.0.1 to 5.1.1 (#72) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#72](https://github.com/jdx/mr-boxington-action/pull/72)
- **(deps)** bump actions/setup-node from 7.0.0 to 7.1.0 (#77) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#77](https://github.com/jdx/mr-boxington-action/pull/77)
- **(deps)** bump jdx/mise-action from 5.1.1 to 5.1.2 (#78) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#78](https://github.com/jdx/mr-boxington-action/pull/78)
- **(deps)** bump jdx/mise-action from 5.2.0 to 5.2.1 (#89) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#89](https://github.com/jdx/mr-boxington-action/pull/89)
- **(deps-dev)** bump @types/node from 26.6.4 to 26.6.5 (#79) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#79](https://github.com/jdx/mr-boxington-action/pull/79)
- **(release)** shorten minimum release age to 2 days (#76) by [@jdx](https://github.com/jdx) in [#76](https://github.com/jdx/mr-boxington-action/pull/76)
- stop restoring caches in release jobs (#74) by [@jdx](https://github.com/jdx) in [#74](https://github.com/jdx/mr-boxington-action/pull/74)
- rebuild dist automatically on Renovate PRs (#81) by [@jdx](https://github.com/jdx) in [#81](https://github.com/jdx/mr-boxington-action/pull/81)

---
## [1.7.2](https://github.com/jdx/mr-boxington-action/compare/v1.7.1..v1.7.2) - 2026-10-11

### 🐛 Bug Fixes

- **(cache)** remove read-only MBX object trees (#62) by [@donbeave](https://github.com/donbeave) in [#62](https://github.com/jdx/mr-boxington-action/pull/62)
- **(cache)** clean managed target before objects export (#68) by [@donbeave](https://github.com/donbeave) in [#68](https://github.com/jdx/mr-boxington-action/pull/68)

### ⚙️ Miscellaneous Tasks

- **(ci)** lint workflows with jactionlint (#69) by [@jdx](https://github.com/jdx) in [#69](https://github.com/jdx/mr-boxington-action/pull/69)
- **(ci)** switch to jactionlint v2 and drop zizmor (#71) by [@jdx](https://github.com/jdx) in [#71](https://github.com/jdx/mr-boxington-action/pull/71)
- **(deps)** bump jdx/mise-action from 4.3.0 to 5.0.1 (#67) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#67](https://github.com/jdx/mr-boxington-action/pull/67)
- **(deps)** bump @actions/cache from 6.2.0 to 6.3.0 (#65) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#65](https://github.com/jdx/mr-boxington-action/pull/65)
- **(deps-dev)** bump @types/node from 26.6.2 to 26.6.4 (#64) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#64](https://github.com/jdx/mr-boxington-action/pull/64)
- **(deps-dev)** bump vitest from 5.0.1 to 5.0.3 (#66) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#66](https://github.com/jdx/mr-boxington-action/pull/66)
- require zizmor in final (#70) by [@jdx](https://github.com/jdx) in [#70](https://github.com/jdx/mr-boxington-action/pull/70)

---
## [1.7.1](https://github.com/jdx/mr-boxington-action/compare/v1.7.0..v1.7.1) - 2026-10-04

### 🐛 Bug Fixes

- **(cache)** await resource samples before reporting (#60) by [@donbeave](https://github.com/donbeave) in [#60](https://github.com/jdx/mr-boxington-action/pull/60)

---
## [1.7.0](https://github.com/jdx/mr-boxington-action/compare/v1.6.0..v1.7.0) - 2026-10-04

### 🚀 Features

- **(cache)** isolate objects caching and support key suffixes (#58) by [@donbeave](https://github.com/donbeave) in [#58](https://github.com/jdx/mr-boxington-action/pull/58)

### New Contributors

* @donbeave made their first contribution in [#58](https://github.com/jdx/mr-boxington-action/pull/58)

---
## [1.6.0](https://github.com/jdx/mr-boxington-action/compare/v1.5.0..v1.6.0) - 2026-10-02

### 🚀 Features

- **(cache)** opt in to saving from pull requests and protected branches (#48) by [@garysassano](https://github.com/garysassano) in [#48](https://github.com/jdx/mr-boxington-action/pull/48)
- add a remote backend that keeps MBX_REMOTE_* settings from earlier steps (#53) by [@jdx](https://github.com/jdx) in [#53](https://github.com/jdx/mr-boxington-action/pull/53)

### 🐛 Bug Fixes

- **(cache)** restore a saving pull request's own entries before its base (#52) by [@garysassano](https://github.com/garysassano) in [#52](https://github.com/jdx/mr-boxington-action/pull/52)

### ⚙️ Miscellaneous Tasks

- **(deps-dev)** bump @types/node from 26.6.1 to 26.6.2 (#54) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#54](https://github.com/jdx/mr-boxington-action/pull/54)
- **(entire)** route checkpoints privately and commit agent hooks (#55) by [@jdx](https://github.com/jdx) in [#55](https://github.com/jdx/mr-boxington-action/pull/55)
- **(entire)** restore lower-cost trail findings (#56) by [@jdx](https://github.com/jdx) in [#56](https://github.com/jdx/mr-boxington-action/pull/56)

---
## [1.5.0](https://github.com/jdx/mr-boxington-action/compare/v1.4.0..v1.5.0) - 2026-09-24

### 🚀 Features

- **(target)** cache a Cargo workspace below the checkout root (#46) by [@garysassano](https://github.com/garysassano) in [#46](https://github.com/jdx/mr-boxington-action/pull/46)

### ⚙️ Miscellaneous Tasks

- **(deps-dev)** bump @types/node from 26.5.1 to 26.6.1 (#44) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#44](https://github.com/jdx/mr-boxington-action/pull/44)
- **(deps-dev)** bump vitest from 5.0.0 to 5.0.1 (#45) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#45](https://github.com/jdx/mr-boxington-action/pull/45)
- add entire trail runners (#42) by [@jdx](https://github.com/jdx) in [#42](https://github.com/jdx/mr-boxington-action/pull/42)

### New Contributors

* @garysassano made their first contribution in [#46](https://github.com/jdx/mr-boxington-action/pull/46)

---
## [1.4.0](https://github.com/jdx/mr-boxington-action/compare/v1.3.1..v1.4.0) - 2026-09-16

### 🚀 Features

- restore object-mode caches from a directory bundle (#41) by [@jdx](https://github.com/jdx) in [#41](https://github.com/jdx/mr-boxington-action/pull/41)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump zizmorcore/zizmor-action from 0.6.3 to 0.6.4 (#38) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#38](https://github.com/jdx/mr-boxington-action/pull/38)
- **(deps-dev)** bump @types/node from 26.4.1 to 26.5.1 (#39) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#39](https://github.com/jdx/mr-boxington-action/pull/39)

---
## [1.3.1](https://github.com/jdx/mr-boxington-action/compare/v1.3.0..v1.3.1) - 2026-09-10

### 🐛 Bug Fixes

- **(cache)** preserve imported objects on hosted runners (#37) by [@jdx](https://github.com/jdx) in [#37](https://github.com/jdx/mr-boxington-action/pull/37)

### 📚 Documentation

- drop the CI performance warning (#32) by [@jdx](https://github.com/jdx) in [#32](https://github.com/jdx/mr-boxington-action/pull/32)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump zizmorcore/zizmor-action from 0.6.2 to 0.6.3 (#34) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#34](https://github.com/jdx/mr-boxington-action/pull/34)
- **(deps-dev)** bump vitest from 4.1.11 to 5.0.0 (#36) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#36](https://github.com/jdx/mr-boxington-action/pull/36)
- **(deps-dev)** bump @types/node from 26.4.0 to 26.4.1 (#35) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#35](https://github.com/jdx/mr-boxington-action/pull/35)

---
## [1.3.0](https://github.com/jdx/mr-boxington-action/compare/v1.2.0..v1.3.0) - 2026-09-05

### 🚀 Features

- add local cache backend (#28) by [@jdx](https://github.com/jdx) in [#28](https://github.com/jdx/mr-boxington-action/pull/28)
- remove the deprecated max-size input (#30) by [@jdx](https://github.com/jdx) in [#30](https://github.com/jdx/mr-boxington-action/pull/30)
- cache the Cargo target tree by default (#31) by [@jdx](https://github.com/jdx) in [#31](https://github.com/jdx/mr-boxington-action/pull/31)

---
## [1.2.0](https://github.com/jdx/mr-boxington-action/compare/v1.1.0..v1.2.0) - 2026-09-01

### 🚀 Features

- use mbx from path when version is omitted (#27) by [@jdx](https://github.com/jdx) in [#27](https://github.com/jdx/mr-boxington-action/pull/27)

### 📚 Documentation

- disclose current CI performance (#23) by [@jdx](https://github.com/jdx) in [#23](https://github.com/jdx/mr-boxington-action/pull/23)

---
## [1.1.0](https://github.com/jdx/mr-boxington-action/compare/v1.0.1..v1.1.0) - 2026-08-31

### 🚀 Features

- scope the generated cache key by rustc identity (#16) by [@jdx](https://github.com/jdx) in [#16](https://github.com/jdx/mr-boxington-action/pull/16)
- key the cache by the toolchain the build names (#17) by [@jdx](https://github.com/jdx) in [#17](https://github.com/jdx/mr-boxington-action/pull/17)
- allow trusted dispatches to seed caches (#18) by [@jdx](https://github.com/jdx) in [#18](https://github.com/jdx/mr-boxington-action/pull/18)
- cache exact mbx build closures (#20) by [@jdx](https://github.com/jdx) in [#20](https://github.com/jdx/mr-boxington-action/pull/20)

### 🐛 Bug Fixes

- roll cache keys for saving dispatches (#19) by [@jdx](https://github.com/jdx) in [#19](https://github.com/jdx/mr-boxington-action/pull/19)
- diagnose unavailable GitHub cache runtime (#22) by [@jdx](https://github.com/jdx) in [#22](https://github.com/jdx/mr-boxington-action/pull/22)

### ⚡ Performance

- cache native links on Linux (#15) by [@jdx](https://github.com/jdx) in [#15](https://github.com/jdx/mr-boxington-action/pull/15)

### ⚙️ Miscellaneous Tasks

- **(deps-dev)** bump @types/node from 26.3.0 to 26.4.0 (#21) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#21](https://github.com/jdx/mr-boxington-action/pull/21)
- automate action releases (#24) by [@jdx](https://github.com/jdx) in [#24](https://github.com/jdx/mr-boxington-action/pull/24)

---
## [1.0.1](https://github.com/jdx/mr-boxington-action/compare/v1.0.0..v1.0.1) - 2026-08-28

### 🚀 Features

- leave a calling card in run summaries (#9) by [@jdx](https://github.com/jdx) in [#9](https://github.com/jdx/mr-boxington-action/pull/9)
- support Windows ARM64 and require immutable releases (#13) by [@jdx](https://github.com/jdx) in [#13](https://github.com/jdx/mr-boxington-action/pull/13)

### 🐛 Bug Fixes

- authenticate release metadata requests (#14) by [@jdx](https://github.com/jdx) in [#14](https://github.com/jdx/mr-boxington-action/pull/14)

### 🔍 Other Changes

- verify mbx downloads against trusted digests (#11) by [@jdx](https://github.com/jdx) in [#11](https://github.com/jdx/mr-boxington-action/pull/11)

### ⚙️ Miscellaneous Tasks

- **(deps)** bump actions/setup-node from 6.5.0 to 7.0.0 (#2) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#2](https://github.com/jdx/mr-boxington-action/pull/2)
- **(deps-dev)** bump typescript from 5.9.3 to 7.0.2 (#5) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#5](https://github.com/jdx/mr-boxington-action/pull/5)
- **(deps-dev)** bump vitest from 3.2.7 to 4.1.11 (#4) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#4](https://github.com/jdx/mr-boxington-action/pull/4)
- **(deps-dev)** bump @types/node from 24.13.3 to 26.3.0 (#3) by [@dependabot[bot]](https://github.com/dependabot[bot]) in [#3](https://github.com/jdx/mr-boxington-action/pull/3)
- add zizmor workflow (#8) by [@jdx](https://github.com/jdx) in [#8](https://github.com/jdx/mr-boxington-action/pull/8)
- watch for advisories on a schedule (#10) by [@jdx](https://github.com/jdx) in [#10](https://github.com/jdx/mr-boxington-action/pull/10)

### New Contributors

* @dependabot[bot] made their first contribution in [#3](https://github.com/jdx/mr-boxington-action/pull/3)

---
## [1.0.0] - 2026-08-24

### 🚀 Features

- add mr boxington setup action by [@jdx](https://github.com/jdx) in [a28458e](https://github.com/jdx/mr-boxington-action/commit/a28458e7450448f44f04002f8eae0da58fa68cc0)

### 🐛 Bug Fixes

- create an empty cache store before saving by [@jdx](https://github.com/jdx) in [db50c8d](https://github.com/jdx/mr-boxington-action/commit/db50c8de19725c43542bf153251e18e19acc3440)

### 🔍 Other Changes

- Configure Renovate (#1) by [@renovate[bot]](https://github.com/renovate[bot]) in [#1](https://github.com/jdx/mr-boxington-action/pull/1)

### 🧪 Testing

- smoke-test the server backend by [@jdx](https://github.com/jdx) in [4bc8084](https://github.com/jdx/mr-boxington-action/commit/4bc808411ff3e26970cdcc17ec61ddb86744e5fe)

### ⚙️ Miscellaneous Tasks

- standardize the final job (#7) by [@jdx](https://github.com/jdx) in [#7](https://github.com/jdx/mr-boxington-action/pull/7)

### New Contributors

* @jdx made their first contribution in [#7](https://github.com/jdx/mr-boxington-action/pull/7)
* @renovate[bot] made their first contribution in [#1](https://github.com/jdx/mr-boxington-action/pull/1)

<!-- generated by git-cliff -->
