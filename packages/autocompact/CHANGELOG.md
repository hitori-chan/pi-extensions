# Changelog

## [0.2.0]

- No footer indicator; `/autocompact` shows the threshold and the context used.

## [0.1.0]

- `/autocompact 200k` sets when pi compacts, per model, through pi's own compaction settings. Each compaction keeps at least half the threshold free, with a smaller `keepRecentTokens` for the model when needed.
