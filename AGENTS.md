# AGENTS.md — bao-court (canonical BAO Court protocol package)

## Canonical repository

`baocommunity/bao-court` is the canonical source for the BAO Court protocol
package: FROST threshold-oracle math, state machines (DKG, selection,
commit/reveal voting, signing), the JIT appeal pipeline (`appealCoordinator.ts`
/ `appealWatcher.ts` / `appealTiming.ts`), settlement-rail contracts and fakes
(LN hold invoices, Liquid P2WSH/Taproot escrow), and the protocol paper
(`docs/FROST_COURT_ORACLE_PAPER.md`).

## Repository rules

1. **Protocol changes land here first.** Downstream hosts vendor this package
   byte-for-byte; changes made in a vendored copy are overwritten by the next
   sync.
2. **Tag every release in the same push, and create the GitHub Release.**
   The package ships by git ref/tag and is not published to npm. After a
   version bump, create an annotated tag and push it with the release commit,
   then create the matching GitHub Release from the changelog notes. Current
   version: **v0.22.0** (the round-key resolver receives the dispute context;
   v2 pseudonymous ballots with a host-injected round-key mapping were added in
   v0.21.0; chunk-aware V2 pool commitments in v0.20.0).
3. **Versioning:** bug fixes → patch; new modules, capabilities, or
   consumer-visible API changes → minor. `1.0.0` is reserved until the trusted
   dealer is replaced with production Pedersen DKG and the public API is
   frozen.
4. **Public repository boundary.** Include protocol math, state machines,
   adapter contracts (`FrostRelayPool`, `LnRail`, `LiquidRail`), fakes, and
   protocol documentation. Keep host-specific rail execution, node
   credentials, market-specific payout logic, business policy, and internal
   hostnames or addresses out of this repository.
5. **Host-injected everything.** The library performs no networking, storage,
   or clock reads of its own; hosts inject transport, storage, and clocks. It
   stays platform-neutral (browser and Node).
6. **Vendor-safe `package.json`.** Consumers may vendor this package with
   dependencies only (no scripts or devDependencies). Do not add runtime
   dependencies that consumers cannot resolve, and keep the published surface
   backward-compatible within a minor line.

## Downstream vendoring

When a downstream host vendors a release, copy the implementation and docs
for that tag, keep the vendored package name/version metadata consistent, and
verify byte-parity before merging. Host-only deployment files stay in the host
repository.

## Public site — court.bao.network

- `site/index.html` is the static landing page (no build step). Keep it
  protocol-accurate and public-only: no internal hosts, credentials, or
  private rail details.
- `.github/workflows/pages.yml` deploys `site/` to GitHub Pages on pushes to
  `main` touching `site/` (`workflow_dispatch` enabled).
- `.github/workflows/check-live-site.yml` compares the published documents and
  assets (`/llms.txt`, `/llms.md`, `/.well-known/llms.txt`, `/robots.txt`,
  `/sitemap.xml`, `/.well-known/security.txt`, images, and icons) to `site/`
  every six hours and on demand. Run `node scripts/check-live-site.mjs` to
  check the live host. The check skips `index.html` and `404.html`; their
  structural properties are asserted in `__tests__/siteDiscovery.test.ts`.
- The same landing page is mirrored by the public `baocommunity/bao.network`
  repository; edit it here only.

### Discovery and delivery invariants

1. `<link rel="canonical" href="https://court.bao.network/">` and `og:url`
   match with the trailing slash. `court.bao.network` is canonical; the
   `bao.network/court/` mirror is the legacy host and is labelled as such in
   machine-facing documents.
2. `og:image` and `twitter:image` are absolute and point at `site/og.png`
   (1200×630); `twitter:card` is `summary_large_image`.
3. `sitemap.xml`, `/.well-known/security.txt`, and `404.html` ship from
   `site/`. `robots.txt` keeps its `Sitemap:` pointer and discovery `Allow`
   carve-outs. `security.txt`'s `Expires` must stay in the future.
4. `llms.txt`, `llms.md`, and `/.well-known/llms.txt` are byte-identical and
   carry no version number.
5. Keep the conventional icon paths (`favicon.ico`, `favicon-32.png`,
   `apple-touch-icon.png`).
6. Keep content first: page scripts belong after `</main>` and `</footer>`,
   except the small `#folio-date` script between `</header>` and `<main>` that
   prevents layout shift. Keep no subresources, preserve the no-JS contract,
   and keep the CSP, accessibility, and performance invariants covered by
   `__tests__/siteDiscovery.test.ts`, `__tests__/siteLanding.test.ts`, and
   `docs/SITE_*`.

Verify: `node scripts/check-live-site.mjs`,
`npx vitest run __tests__/siteDiscovery.test.ts
__tests__/siteLanding.test.ts`.

## Verify before tagging

```bash
npm test                  # vitest suite
npm run typecheck         # package typecheck
npm run typecheck:scripts # scripts typecheck
npm run typecheck:tests   # tests typecheck
npm run simulate:court    # deterministic end-to-end court simulation
node scripts/cross-check.mjs # evidence-pointer check
```

## Contribution docs

- Issue tracking: GitHub Issues (`gh` CLI) — see `docs/agents/issue-tracker.md`.
- Domain glossary and ADRs: `CONTEXT.md`, `docs/GLOSSARY.md`, `docs/adr/` —
  see `docs/agents/domain.md`.
