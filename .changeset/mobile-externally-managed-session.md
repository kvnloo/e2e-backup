---
"@e2e-dev/mobile": patch
---

`mobile({ session, externallyManaged: true })` attaches to an agent-device session that something outside the run opened. The engine drives that exact session on the daemon that holds it, through a provider's lease when `device` is a `DeviceProvider`. It never starts or replaces that daemon, boots the device, starts the iOS runner, or closes the session, including after a failure. The target runs one worker. A second context, a second target or `launch()` on the same session, and `context.closeApp()` are `UNSUPPORTED_CAPABILITY`. A missing session, or one on another platform or device, fails the run with `ENGINE_FAILURE`.
