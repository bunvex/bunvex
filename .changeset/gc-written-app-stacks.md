---
"@bunvex/server": patch
---

An app error's stack keeps the app's own frames, mapped to its sources, when it comes back from an execution worker or a nested call, also when Bun's garbage collector wrote the stack after the JIT recompiled the code (oven-sh/bun#50358, where the runtime skips `Error.prepareStackTrace` and leaves the bundle's positions and the server's frames).
