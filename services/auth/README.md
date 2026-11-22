# auth-service

Registration and login. Runs as **3 replicas**; it's stateless, since users live in MongoDB.

- `POST /auth/register` `{email, password, name}` → 201 `{token, user}`; 409 `EMAIL_TAKEN`
- `POST /auth/login` `{email, password}` → 200 `{token, user}`; 401 `INVALID_CREDENTIALS`
- `GET /health` → `{status, mongo}` (503 if Mongo is unreachable)

Details:
- Passwords are hashed with native `bcrypt` (cost `BCRYPT_ROUNDS`=10). Hashing runs on libuv's thread pool, so the event loop stays free (health checks keep answering under load). It is about 5× the login throughput of pure-JS `bcryptjs`, which Phase 1 used and which the login-spike test showed to collapse under load.
- Passwords must be 8–72 bytes. bcrypt ignores everything after 72 bytes, so longer ones are rejected rather than silently cut.
- Emails are trimmed and lower-cased, and must be unique (index `email_unique`).
- An unknown email is still compared against a dummy hash, so its response time is the same as a wrong password's.
- JWT: HS256, payload `{sub, email, name}`, expiry `JWT_EXPIRES_IN` (1d).
- Startup retries the Mongo connection with backoff, because Mongo may still be starting.

**Test:** `npm test` (uses an in-memory user store; no Mongo needed).
Configuration: [.env.example](.env.example).
