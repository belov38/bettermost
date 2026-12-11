# Security Policy

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

To report a vulnerability in Bettermost (server, webapp, mobile, desktop, `harness-runner`, `push-proxy`, Calls plugin, Helm chart, or `push.bettermost.org`), please use one of the following private channels:

1. **GitHub Security Advisories (Preferred):** [Report a vulnerability privately](https://github.com/belov38/bettermost/security/advisories/new) on the Bettermost repository.
2. **Email:** Send details to [support@bettermost.org](mailto:support@bettermost.org).

Please include:

- A clear description of the vulnerability and its potential impact.
- The affected component(s) and version/tag (or commit SHA).
- Minimal steps to reproduce or a proof of concept.
- Any suggested mitigations or patches, if available.

We aim to acknowledge reports promptly, coordinate remediation, and credit reporters in the release advisory unless anonymity is requested.

## Supported Versions

Security fixes are applied to `main` (built daily as `:nightly`) and shipped in the latest stable release series on [GitHub Releases](https://github.com/belov38/bettermost/releases):

| Channel / Version | Supported |
| --- | --- |
| Latest stable (`v0.3.x`) | Yes |
| Daily `nightly` (`main`) | Yes |
| Older minor releases (`< v0.3.0`) | No — upgrade to latest stable |

## Upstream Security Advisories

Bettermost is an independent fork of Mattermost. Upstream security advisories are monitored via [`UPSTREAM.yaml`](UPSTREAM.yaml) and `tools/check-upstream.py`, and applicable fixes are ported to Bettermost on a best-effort basis.

If you discover a vulnerability that originates in upstream Mattermost, please also consider reporting it to Mattermost via their [Responsible Disclosure Policy](https://mattermost.com/security-vulnerability-report/).
