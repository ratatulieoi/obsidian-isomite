# Contributing to Isomite

Thanks for helping improve Isomite.

## Before opening an issue

- Search existing issues first.
- Use a copied test vault and a dedicated empty R2 bucket.
- Never post R2 credentials, pairing codes, passphrases, recovery keys, plugin `data.json` or local backup ZIPs.
- Include the Obsidian version, Isomite version, operating system, and clear reproduction steps.

For suspected security vulnerabilities, do not publish sensitive details in a public issue. Use GitHub's private security advisory reporting for this repository.

## Development setup

Requirements:

- Node.js 22
- npm

```bash
git clone https://github.com/ratatulieoi/obsidian-isomite.git
cd obsidian-isomite
npm ci
npm run lint
npm test
npm run build
```

The production bundle is written to `main.js`. Pull requests and pushes to `main` run lint, tests and the production build with read-only repository access. Only the release workflow publishes assets or attestations.

## Verify sync changes

Run `npm test -- test/sync-integration.test.ts test/transaction-faults.test.ts test/settings-store.test.ts` for the plugin entry point, interruption matrix and settings recovery. The fixture uses a simulated Obsidian host, in-memory R2 and synthetic credentials. It exercises the real planner, encryption, conditional writes, recovery and checkpoint storage. Modal tests use a simulated DOM. No suite needs a live vault or token.

For changes to recovery, interrupt the sync before and after each durable write. Restart both devices. Check the resulting files, recovery plan and published revision. Sync again and check that the devices agree without another conflict copy. Never fix a failed recovery by dropping an unverified plan. Simulate silent and torn settings writes, stale writers, unavailable progress files, editor saves during apply and incomplete secret persistence. Verify the result after a full app restart as well as a plugin reload.

For performance changes, report file-body reads, metadata calls, cumulative journal bytes and R2 requests separately. Use distinct 4 KiB notes for a first download of 1,000 files and for one edit in 10,000 files. Measure duplicate uploads separately with 1,000 copies of one new template. Measure the first full verification after startup separately from later incremental checks. A reduction in bookkeeping does not establish an end-to-end speedup.

Before release, use disposable vaults and a test bucket on desktop and mobile. Verify secret migration and restart, keyboard and screen-reader review, mixed-case paths, offline resume, low-space backup failure, large attachments and restore-as-copy. Check actual device memory and elapsed time separately from in-memory measurements.

## Pull requests

1. Create a focused branch from `main`.
2. Add or update tests for behavioral changes.
3. Run:

   ```bash
   npm run lint
   npm test
   npm run build
   git diff --check
   ```

4. Explain the user-visible behavior, safety impact, and tests in the pull request.

Keep synchronization changes conservative: never resolve ambiguity by discarding content, never bypass conditional R2 writes, and preserve the review-before-apply model.

Do not manually edit generated release notes or changelogs.

## Style

- Use TypeScript with strict typing.
- Keep storage and sync classification logic testable without Obsidian.
- Prefer small, explicit changes over broad rewrites.
- Keep desktop and mobile compatibility.
- Avoid adding network services, analytics, or telemetry.

## Release process

Maintainers publish version tags matching `manifest.json`. GitHub Actions runs tests, reproduces `main.js`, creates build-provenance attestations for release assets, and publishes the GitHub release.
