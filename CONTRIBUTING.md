# Contributing to `bv-transfer`

Thank you for your interest in contributing to **bv-transfer**! This document outlines the workflow, coding standards, and testing expectations for contributions.

## Prerequisites

- **Node.js** `>= 24.0.0`
- **npm** `>= 10.0.0`

## Local Setup

```bash
git clone https://github.com/xbvuno/bv-transfer.git
cd bv-transfer
npm install
```

### Useful Scripts

| Command | Description |
| --- | --- |
| `npm run typecheck` | Run TypeScript strict type checking (`tsc --noEmit`) |
| `npm test` | Run all unit & integration tests with Vitest |
| `npm run build` | Bundle the CLI to `dist/cli.js` using `tsup` |
| `npm run dev` | Watch mode for local development |
| `npm link` | Install your local build globally as `bv-transfer` for manual testing |

## GitHub Flow & Branching

1. **Never commit directly to `main`.** The `main` branch is protected.
2. Create a descriptive feature or fix branch from `main`:
   ```bash
   git checkout -b feat/my-feature
   # or
   git checkout -b fix/my-bugfix
   ```
3. Make your changes and add/update tests in `tests/`.
4. Verify everything passes locally before pushing:
   ```bash
   npm run typecheck && npm test && npm run build
   ```
5. Push your branch and open a **Pull Request** targeting `main`.

## Commit Message Convention

This repository follows **[Conventional Commits](https://www.conventionalcommits.org/)**:

```text
type(scope): short imperative description
```

Common types:
- `feat`: A new feature
- `fix`: A bug fix
- `refactor`: Code restructuring without behavior changes
- `test`: Adding or updating tests
- `docs`: Documentation updates
- `ci`: CI/CD workflow changes
- `chore`: Dependencies, build config, or maintenance

Examples:
- `feat(cli): add --pin option for protected transfers`
- `fix(discovery): handle multicast join errors on restricted interfaces`
- `test(files): add path traversal security assertions`

## Releasing a New Version

Merging a PR into `main` automatically runs the **Publish to npm** workflow:
- If `"version"` in `package.json` has been bumped (e.g., `npm version patch|minor|major`), CI verifies `typecheck + test + build` and publishes the new version to npm with provenance.
- If `"version"` is unchanged, the publish step is skipped cleanly.
