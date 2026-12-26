# PolyPage

Manifest V3 browser translator extension (Chrome/Edge main line + Firefox MV3 MVP) built with TypeScript and an optional C#/.NET Native Messaging Host (`native-host/PolyPage.slnx`). Active specification: [`PolyPage-4.2.md`](PolyPage-4.2.md).

## Build & Verify

```bash
npm run verify          # typecheck + vitest + build + dotnet test native-host/PolyPage.slnx
npm run test:contract   # native gateway contract tests
npm run smoke -- --isolated  # Edge smoke check with FFmpeg, no host registration
npm run build:firefox
npm run firefox:gateway -- --missing --offline-pdf --offline-ocr --storage-probe
npm run firefox:gateway -- --fixture-host
```

- Windows CI (`.github/workflows/ci.yml`) tests Node 22.12.0 and 24. Browser validation (`.github/workflows/browser-validation.yml`) uses Node 24. Both workflows use the .NET 10 SDK (gateway and tests target `net10.0`).
- Firefox `--missing` expects exit 3 with `fallbackVerified=true`. On Windows `--fixture-host` expects exit 0 with `fixtureVerified=true`. Full `npm run smoke` and `npm run verify:all` register and remove a test gateway. Use those only on disposable Windows runners authorized for registry changes.

## Architecture & Invariants

- **ADRs & domain terms**: Follow [`CONTEXT.md`](CONTEXT.md) and [`docs/adr/`](docs/adr/) (0001 translation pipeline, 0002 OCR roundtrip, 0003 page translation, 0004 ASR roundtrip, 0005 provider capabilities).
- **Protocol & schema alignment**: Settings use `schemaVersion: 6`. Extension messages use `v: 6` and also accept v5 or an absent version. Native messaging uses gateway `ProtocolVersion = 2`. Keep both ends of each protocol in sync.
- **Translation hygiene**: Strip model thinking tags (e.g. `<think>`) consistently and treat empty stripped results as failures rather than writing them into cache/TM.

## Docs & Agent Config

- Domain glossary: [`CONTEXT.md`](CONTEXT.md)
- ADRs & specs: [`docs/adr/`](docs/adr/), [`PolyPage-4.2.md`](PolyPage-4.2.md)

## Conventions

- Commit messages, issues, and PR text: **English**.
- Do not commit or push unless explicitly requested.
