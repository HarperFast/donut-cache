# Contributing to @harperfast/donut-cache

Thanks for your interest. Please open an issue to discuss a change before sending a pull request, so we can agree on the approach first. Report security vulnerabilities as [SECURITY.md](SECURITY.md) describes, not in an issue.

## Development

Requires Node 24.

```bash
npm install
npm test
npm run typecheck
npm run build
npm run example
```

`npm test` runs in process; `npm run example` runs the example in a real Harper. The README's Develop section says what each does.

CI installs with `npm ci`, which builds `dist/`, then runs `npm run typecheck` and `npm test` on every pull request. `npm run example` needs `openssl` and free ports 9945, 9946 and 8443; run it when you change how the plugin loads or serves requests.

## Pull requests

- Keep a change to one purpose, with tests for new or changed behavior.
- Code style: TypeScript that Node can run by stripping types (no enums or parameter properties), tabs, semicolons, named exports, and file extensions in imports.
- Comments say why, not what the code does.
- A change to an invariant updates [DESIGN.md](DESIGN.md); a change users see updates [README.md](README.md).

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
