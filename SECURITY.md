# Security

## Reporting a problem

Please report vulnerabilities through [a private security advisory](https://github.com/nandinibhagwat/Sitepulse/security/advisories/new), not a public issue. Include the steps to reproduce it and what an attacker could do.

Only the latest version on `main` is maintained.

## Running your own copy

- Use your own random `JWT_SECRET` and `POSTGRES_PASSWORD`. The Compose defaults are for local use only.
- Set `CORS_ORIGINS` to your dashboard's address and `METRICS_TOKEN` if `/metrics` is reachable.
- Behind a proxy, set `TRUST_PROXY` to the number of proxies, so that the sign-in limit applies to each visitor. Do not set it when the API is reached directly, because callers could then invent their address.
- Change the Grafana password before exposing it.
- Protect the database and its backups. Alert webhook addresses are stored there as plain text, and anyone who has one can post to that channel.

## Known limits

- While Redis is unreachable, each API process counts sign-in attempts separately.
- Access tokens cannot be revoked before they expire after one hour.
