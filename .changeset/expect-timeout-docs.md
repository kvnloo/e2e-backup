---
'e2e': patch
'@e2e-dev/core': patch
---

`e2e run --help` names `expect.timeout` as the config default of `--assertion-timeout`, and the config types mark `assertionTimeout` and the top-level `toPass` `@deprecated` in favor of `expect.timeout` and `expect.toPass`. Both still work.
