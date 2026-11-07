# ASC MHL schema (vendored)

The XML schemas the generation writer's output is validated against (`apps/worker/src/exporters/ascmhl.test.ts`).

- Specification: ASC Media Hash List 2.0, <https://github.com/ascmitc/mhl>
- Release: `v1.2` (2025-07-04), commit `0fb61f1e4c7c1c3ff422449aa6f091ce0d3b7687`, the same release as the PyPI package `ascmhl==1.2` that `corepack pnpm preflight:linux` installs as the reference tool.
- Source: `https://raw.githubusercontent.com/ascmitc/mhl/v1.2/`
- Licence: MIT, `LICENSE.md` in this folder (copied from the repository root).

| File here                           | Upstream path                                   |
| ----------------------------------- | ----------------------------------------------- |
| `ASCMHL.xsd`                        | `xsd/ASCMHL.xsd` (a generation file)            |
| `ASCMHLDirectory.xsd`               | `xsd/ASCMHLDirectory.xsd` (the chain file)      |
| `ASCMHLDirectory__combined.xsd`     | `xsd/ASCMHLDirectory__combined.xsd`             |
| `0001_TEST01_2019-10-11_155603.mhl` | `xsd/examples/0001_TEST01_2019-10-11_155603.mhl` |
| `ascmhl_chain.xml`                  | `xsd/examples/ascmhl_chain.xml`                 |

The files are verbatim. `ASCMHLDirectory.xsd` imports `ASCMHL.xsd` from the `master` branch on raw.githubusercontent.com;
the test validates a chain file with `ASCMHLDirectory__combined.xsd` and the two schemas preloaded, so libxml2 finds the
namespace already imported from the local copy and skips the network location (it logs that as a warning).

To update: fetch the same five files and `LICENSE.md` from the new tag, change the release and commit above and the pinned
`ASCMHL_VERSION` in `scripts/preflight-linux.mjs` together, and run the suite.
