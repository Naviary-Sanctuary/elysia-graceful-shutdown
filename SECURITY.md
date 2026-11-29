# Security Policy

## Supported versions

Security fixes are applied to the latest development line first.

| Version                   | Supported |
| ------------------------- | --------- |
| `1.0.x`                   | Yes       |
| `0.x`                     | Yes       |
| Earlier pre-release lines | No        |

## Reporting a vulnerability

Please report vulnerabilities through GitHub Security Advisories for this repository or contact the maintainers privately(window95pill@gmail.com). Do not open a public issue for an unpatched security problem.

## Scope notes

For reports involving shutdown, include the Bun, Elysia, and plugin versions, your shutdown configuration, and the observed impact. For example, describe whether active connections kept the server alive past its deadline or cleanup ran while requests were still using shared resources.
