# Security

## Reporting a problem

Please report vulnerabilities through [a private security advisory](https://github.com/nandinibhagwat/Sitepulse/security/advisories/new), not a public issue. Include the steps to reproduce it and what an attacker could do.

Only the latest version on `main` is maintained.

## Running your own copy

- Use your own random `JWT_SECRET` and `POSTGRES_PASSWORD`. The Compose defaults are for local use only.
- Set `CORS_ORIGINS` to your dashboard's address and `METRICS_TOKEN` if `/metrics` is reachable.
- Change the Grafana password before exposing it.

## Known limits

- The sign-in limit is kept in memory, so it applies to each API process separately.
- Access tokens cannot be revoked before they expire after one hour.
