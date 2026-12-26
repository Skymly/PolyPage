# Historical settings checks

All inputs are synthetic. Each JSON sample is frozen before the current normalizer runs.
The unit tests use simulated older readers. To run the historical readers, supply four
trusted source trees, each containing its own `src/` and `public/manifest.json`.

```sh
node scripts/check-settings-history.mjs <1.0-source> <2.0-source> <3.0-source> <4.0-source>
node scripts/check-settings-41.mjs <4.1-source>
```

The first check reads each next-version sample with the corresponding previous
implementation. It compares all user settings, ignoring generated built-in rules and
excluding only fields introduced in the newer schema. The second command requires an
independent 4.1 source tree and reads settings serialized by the current extension.

| Reader | Verified source revision | Input |
|---|---|---|
| 1.0.0 | `491ed8e74ad7796bb3c3676877f98d5910b5ff58` | settings-v2.json |
| 2.0.0 | `7352e01350dada8974e74c0b06751ca16707e38b` | settings-v3.json |
| 3.0.0 | `3e2c8daa35be77029e5f15a97a900b6c7be0d0c9` | settings-v4.json |
| 4.0.0 | `d6471dc9c9575de300836500770ad4550a38c8f9` | settings-v5.json |

The v2, v3 and v4 samples are JSON serializations of the matching historical
`normalizeSettings` functions at the revisions above. Inputs come from the
synthetic literals at `9f38ed4db493b9cfaefbe2b8b79657e561c8988c`.

- v2 uses `v1Settings` from `tests/migration.test.ts` with glossary entry
  `a` → `b`, glossary version 3 and failover chain `["my-openai"]`.
- v3 uses `v2Settings` from `tests/migration3.test.ts` with
  `pdfViewer.maxConcurrentPages = 5` and `imageTranslate.trigger = "contextMenu"`.
- v4 uses `v3Settings` from `tests/migration4.test.ts`.
- v5 is the `v5Settings` literal in `d05f66f66f41c55278027e2740c494282ab03f6a:tests/migration6.test.ts`.
  It is a synthetic historical sample. Verification with a real 4.1 reader still requires the second command.
