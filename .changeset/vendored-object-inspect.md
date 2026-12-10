---
"@bunvex/server": patch
---

An object a function logs renders as `{ … }` again where @bunvex/server is installed from npm. The fix for objects from the functions' realm was a patch to object-inspect that only applied inside the bunvex repository, so an app's logs read `Object [Object: null prototype] { … }`. @bunvex/server now carries its own copy of object-inspect 1.13.4 with the fix (MIT; credited in NOTICE) and no longer depends on the package.
