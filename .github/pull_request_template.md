## What this changes

<!-- What the change does and why, in a few sentences. Link the issue it closes: "Closes #123". -->

## How it was tested

<!-- The tests you added, and the commands you ran. A bug fix starts with a test that fails without the fix. -->

## Checklist

- [ ] `corepack pnpm lint` passes
- [ ] `corepack pnpm -r --if-present typecheck` passes
- [ ] `corepack pnpm test` and `corepack pnpm test:scripts` pass
- [ ] A web component changed: `corepack pnpm cypress:component` passes
- [ ] A new behaviour or a fixed bug has a test that was seen to fail without the change
- [ ] A user-visible change updates the docs (README, docs/operations.md, docs/plugins.md, docs/api.md)
- [ ] The dependencies changed: `node scripts/third-party.mjs --refresh` was run and `THIRD-PARTY-NOTICES.md` and `scripts/third-party-licenses.json` are committed
- [ ] Nothing writes to a card, and nothing moves or deletes a file that was not recorded as copied
- [ ] No secret, token or personal path is in the change, the tests or the fixtures
- [ ] The commit messages start with `feat`, `fix`, `test`, `chore` or `docs`
