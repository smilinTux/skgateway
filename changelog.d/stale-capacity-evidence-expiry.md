### Fixed

- Incident 2026-12-15 (chiap01): five z.ai model ids were refused for 68 to 88 days by model throttle records written in September and October, while z.ai served every one of them. The recovery scheduler only probes records still inside the 48 hour evidence window and only the fleet recovery ids, and ordinary requests are refused while a record reads throttled, so a model record that aged out could never be rechecked. A model-scope throttle older than the evidence window whose retry deadline has passed now reads as `unknown`: the next real request is admitted and its outcome clears or rewrites the record. Provider-wide evidence is unchanged and stays fail closed.
- `glm-5.3-flash` and `glm-5.4` join the z.ai recovery probe ids, so a single 429 on either no longer holds it until the evidence window runs out.

### Added

- Shared model card for `glm-5.4` (XL, 1M context, tools and reasoning), measured on the ZCode Coding Plan.

Needs a release and a deploy to take effect. No live gateway restart or capacity-store edit is part of this change.
