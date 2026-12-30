# Outpost login service: rules for working in this repo

Read `README.md` and `docs/contract.md` first.

- **Local only, unless the maintainer asks for it:** no pushes, no GitHub writes, no AWS, no DNS, no contact with live services or live RPCs. Do not read `.env` files or keys in sibling folders.
- **This repo is public.** Invented fixtures only. No secrets, live hostnames, IPs, account ids, personal data or licensed fonts, also not in commit messages.
- Local secrets start with `local-only`. `src/config.ts` refuses them outside `APP_ENV=local`.
- Node 24 runs TypeScript directly: `import x from './file.ts'`, `import type`, no enums, no parameter properties, no namespaces. TypeScript strict, no `any` without a reason.
- The simplest code that does the job. Small files, clear names, comments only for why. No speculative options.
- What a project may do is in its entry in `src/clients`, and nowhere else. No code asks for a client by its name.
- The wiki and the forum rely on `docs/contract.md`. Only add to it. A change also goes into the wiki repo, with the same bytes in `contracts/outpost-wiki.json` and its `docs/login-contract.json`. This service is deployed first.
- `verify` and `contractAccepts` in `src/chain.ts`, and `infra/release/database.sh`, also exist in the wiki repo. A fix belongs in both; `pnpm verify` there fails while they differ.
- `sub` is the account id in the forum: its form, the checksummed address, never changes.
- "Could not check" is never "no" in a message, and never lets anybody in.
- Text for people is plain and short, and says what to do next.
- Tests use vitest, with real Postgres, a real local chain and real HTTPS. Servers in tests take port 0.
- Do not weaken or skip a test to make it pass.
- `pnpm quick` after every small step, `pnpm verify` before main, staging and a release.
