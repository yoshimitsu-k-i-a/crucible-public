# Contributing

Start with a small reproducible example and the behavior you expect. Use synthetic data. Keep changes focused and preserve checks that catch prior regressions.

Run `npm ci`, `npm run build`, `npm run typecheck` and `npm test`. For UI changes, include an English screenshot using sample content and check long labels and Japanese task input. For measurement changes, document how observations were obtained and run `node benchmarks/report.mjs --check`. Do not commit local runtime data or provider transcripts.
