# Releasing

Publishing is driven by git tags. Pushing a tag that starts with `v` is the
only thing that triggers a release; nothing is published from `main` on its
own.

## How a version reaches npm

There are two separate pieces of state, and they have to agree:

| Where | What it is | Who reads it |
| --- | --- | --- |
| `package.json` `"version"` | the version that actually lands on npm | npm |
| the git tag `vX.Y.Z` | a pointer to a commit, and the trigger | GitHub Actions |

A tag is just a label on a commit. It does **not** change the published
version — npm only ever reads `package.json`. The tag exists so that the
release workflow knows which commit to build, and so that the published
version is traceable back to an exact tree.

Because it is easy to bump one and forget the other, `release.yml` compares
them and aborts the run if `vX.Y.Z` does not match `"version": "X.Y.Z"`.

## Cutting a release

`npm version` bumps `package.json`, commits, and creates the matching tag in
one step, which keeps the two in sync by construction:

```sh
git checkout main
git pull

npm version patch     # 0.1.2 -> 0.1.3   (or: minor / major / 1.2.3)
git push origin main
git push origin v0.1.3
```

`git push` on its own does not push tags — the tag has to be pushed
explicitly (or with `git push --follow-tags`). Pushing the tag is what starts
the `Release` workflow.

The workflow then re-runs typecheck, lint, build, tests, the smoke test and
the exports check against the tagged commit before publishing. A red release
run means nothing was published.

## Authentication: trusted publishing

There is no `NPM_TOKEN` secret in this repository, by design.

The package is configured on npmjs.com with a **trusted publisher** pointing
at this repo and at the `release.yml` workflow. At publish time npm requests a
GitHub OIDC token (this is what `id-token: write` is for), hands it to the
registry, and gets a short-lived credential back. Nothing long-lived is stored
anywhere.

Two requirements are easy to miss:

- **npm 11.5.1 or newer.** Older npm has no OIDC support at all. It falls back
  to the placeholder `NODE_AUTH_TOKEN` that `actions/setup-node` writes into
  `.npmrc`, and the registry rejects that with `E404 ... PUT
  https://registry.npmjs.org/<pkg> - Not found`. The 404 is misleading: the
  registry answers 404 rather than 403 on an unauthorized publish so that it
  does not leak which private packages exist. The workflow upgrades npm
  explicitly to avoid this.
- **The workflow filename must match** the one registered on npmjs.com. If
  `release.yml` is ever renamed, update the trusted publisher too, or publishes
  start failing.

Provenance is generated automatically under trusted publishing, so
`npm publish` needs no `--provenance` flag. `publishConfig` in `package.json`
carries `access` and `provenance`.

## If a release fails

Nothing is published unless the final step succeeds, so a failed run is safe
to redo. Fix the problem on `main`, then move the tag:

```sh
git tag -d v0.1.3
git push origin :refs/tags/v0.1.3    # delete the remote tag
# ... land the fix on main ...
git tag v0.1.3
git push origin v0.1.3
```

Note that the workflow that runs is the one **in the tagged commit**. Fixing
`release.yml` on `main` does nothing for an existing tag — the tag has to be
recreated on top of the fix.

Never move a tag whose version already published successfully. npm does not
allow republishing a version, so bump to a new one instead.
