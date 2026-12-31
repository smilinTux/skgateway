### Fixed

- `sk-l` and `sk-l-public` no longer drop DeepSeek silently. The pool admitted it, but the router could
  not name the `deepseek` backend and removed it from the candidate chain, so its turn went to the next
  model, or to a 503 when it was the only member. DeepSeek requests are also attributed to a provider and
  the `cloud` rail in metrics now.
