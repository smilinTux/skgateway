### Added

- Claude can serve `sk-l` and `sk-l-public` on an instance that names `anthropic` in `routing.generic_bucket_providers`. Without that entry nothing changes, since Claude may bill per call.
- Cards for `gpt-6.3-astra` (XL), `gpt-6.2-sol` (L), `gpt-6.1-terra` (M), `gpt-6-luna` (S), `claude-fable-5-2` (XL) and `claude-haiku-5-5` (S). Without a card a model reached only the S pools. A card also makes a model eligible for tool-using requests, so check `generic_bucket_excluded_models` when upgrading an instance that serves these ids.

### Fixed

- A model or provider disabled in `routing.generic_participation` is now out of the pool everywhere: `sk-xl` ignored the setting, and `/admin/buckets` listed disabled models as members.
