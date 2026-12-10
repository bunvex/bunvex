---
"@bunvex/core": patch
"@bunvex/server": patch
---

`ctx.auth.signJwt`'s out-of-range error names the `expiresInSeconds` option it is about. Creating an S3 export refuses a region that is empty or longer than 63 bytes (`InvalidS3Region`), and creating an integration of a type the deployment already has answers "This deployment already has this integration. Delete the existing one first."
