---
"@bunvex/persistence": patch
---

MySQL without TLS (`DO_NOT_REQUIRE_SSL`) logs in again with mysql2 3.26: for MySQL 8's `caching_sha2_password` the driver fetches the server's RSA key, as the reference backend's driver does, where mysql2 3.26.0 started refusing the first login after a server restart. The optional `mysql2` peer is now `>=3.26.0`, the first version that knows the option.
