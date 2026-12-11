# Contributing to Bettermost

Thank you for your interest in contributing to Bettermost!

## Ways to Contribute

- **Report bugs** or **request features** using the templates in [GitHub Issues](https://github.com/belov38/bettermost/issues).
- **Submit Pull Requests** with fixes, features, deployment improvements, or upstream security ports.
- **Report security vulnerabilities privately** — see [`SECURITY.md`](SECURITY.md).

## Development Setup

Bettermost is a monorepo with per-component toolchains managed by [mise](https://mise.jdx.dev). See the [Development](README.md#development) section of `README.md` for prerequisites and `make` targets (`make setup`, `make test-<component>`, `make build-<component>`).

## Pull Request Guidelines

1. **Branch from `main`:** Create a focused branch (`feat/`, `fix/`, `security/`, `sync/`, `chore/`) from the latest `main`.
2. **One change per PR:** Keep PRs scoped to a single fix or feature, including any required updates across server, webapp, mobile, desktop, runner, migrations, tests, and docs.
3. **Conventional PR titles:** Use plain-language conventional commits (for example, `fix(webapp): threads no longer jump to the top after a reply`). PR titles become squash commit subjects and changelog entries.
4. **Fill out the PR template:** Include a clear summary, concrete verification steps/results, screenshots for UI changes, and a `release-note` block (`NONE` when there is no user/admin-facing change).
5. **Run local checks:** Verify build, typecheck, and unit tests for each component you touched before opening the PR. GitHub Actions CI must be green before merging.
6. **Respect branding and licensing:**
   - Do not introduce Source Available or proprietary code.
   - Do not add user-visible Mattermost branding, URLs, or bundle IDs (see [`branding.config.json`](branding.config.json)).
   - When porting commits from upstream Mattermost or community forks, preserve original author attribution, include `Upstream:` / `Upstream-Status:` trailers, and update [`UPSTREAM.yaml`](UPSTREAM.yaml).

## License

By contributing to Bettermost, you agree that your contributions will be licensed under the same open-source license(s) as the component you modify (AGPL v3 for `server/` except `server/templates/`, `server/i18n/`, and `server/public/`, which are Apache 2.0 per [`LICENSE.txt`](LICENSE.txt), plus AGPL v3 for `plugins/calls/` and `harness-runner/`; Apache 2.0 for `webapp/`, `mobile/`, `desktop/`, `push-proxy/`, `deploy/`, and `website/`). See [`LICENSE.txt`](LICENSE.txt) and, where present, a component's own `LICENSE.txt` (`desktop/`, `mobile/`, `plugins/calls/`, `push-proxy/`, `server/public/`, `webapp/channels/`).
