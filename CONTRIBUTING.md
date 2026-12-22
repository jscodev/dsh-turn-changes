# Contributing to dsh-turn-changes

English · [简体中文](./CONTRIBUTING.zh-CN.md)

Contributions are welcome. Please keep changes focused and consistent with the existing code and documentation.

## Reporting Issues

- Search existing issues before opening a new one.
- Use the issue templates for bug reports and feature requests.
- Report security vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).
- Community participation is covered by [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## Development

Requirements: Node.js 20 or newer and npm.

```bash
git clone https://github.com/jscodev/dsh-turn-changes.git
cd dsh-turn-changes
npm install
npm test
npm run typecheck
```

`npm test` builds the project and runs the test suite.

## Pull Requests

- Keep each pull request focused on one change.
- Add or update tests for behavior changes.
- Update `README.md` and `README.zh-CN.md` together when user-facing behavior changes.
- Update both `CHANGELOG.md` and `CHANGELOG.zh-CN.md` for user-facing changes.
- Write commit messages in English.
- Leave version bumps, tags, and publishing to the maintainer.
