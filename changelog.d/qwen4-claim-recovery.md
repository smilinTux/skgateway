### Fixed

- Retry quarantined local Qwen4 routes in the background after their cooldown. Each bounded probe goes through the normal admission and response checks on the exact backend. A valid completion restores that route without waiting for user traffic.
