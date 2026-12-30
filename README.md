# Outpost login service

People sign in here with their wallet, for the wiki, the forum and later projects of ours. It is an OpenID Connect provider with a PostgreSQL database of its own. It also asks wallets to sign messages for projects that may do that, and shows names and pictures.

**This repo is public.** Never put keys, live addresses, personal data or licensed fonts in it. Whoever can change this code can sign in as anybody, so give few people write access, and never install the wiki's GitHub apps here.

- What the wiki relies on: `docs/contract.md`
- The servers, AWS and all runbooks: `infra/` and `docs/runbooks/` in the wiki repo
- The forum's plugin has a repo of its own

## Try it

You need Node 24, `corepack enable` and Docker.

```sh
pnpm install
pnpm stack up -d --wait               # a database on 127.0.0.1:15435
pnpm exec vitest run test/sign.test.ts
```

To click through it, run `pnpm dev` in the wiki repo. It builds and starts the service from this folder, when both repos are next to each other and this one is called `auth`. Otherwise set `LOGIN_DIR`.

Pictures of all pages: `AUTH_SCREENSHOTS=/some/folder pnpm exec vitest run test/browser.test.ts` (once before: `pnpm exec playwright install chromium`).

## Check it

| Command       | What it checks                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `pnpm quick`  | Formatting, types, and all tests except the browser and the built files                                                      |
| `pnpm verify` | Everything, also the deployment files and the image. A push to `main` or `staging` needs it, for exactly the committed files |
| `pnpm build`  | Nothing. It makes `dist`, which the image and the wiki's tests use                                                           |

After a change that the wiki can notice, also run `pnpm verify` in the wiki repo. It runs both services together. Backup, restore and deploys are rehearsed there too.

## Add a project

1. Write `src/clients/<project>.ts`, like `outpost-forum.ts`, and add it to the list in `src/clients/index.ts`. Give it `signs` or `namesVisitors` only if it needs them.
2. Add its two lines to `infra/release/settings.txt`: `auth/<SETTING>_ORIGIN?` and `auth/<SETTING>_CLIENT_SECRET?`. If the service must not start without the project, leave out the `?` and give the entry `required: true`: the first stops the deploy, the second the service.
3. Put both values in SSM Parameter Store, under `/outpost/<environment>/auth/`. The secret needs 32 characters or more (`openssl rand -hex 32`), and another one in each environment.
4. Run `pnpm verify` and deploy.
5. In the project, use any OpenID Connect library: code flow, PKCE with S256, `client_secret_basic`, scope `openid profile`. The issuer is the address of this service. `sub` is the wallet address.

There is no page that asks people whether they agree, so **add only our own projects**. Someone who is signed in gets into a new project without another click. Each project also appears in the links on the error page and the signed-out page.

## Deploy

By hand, in GitHub: Actions > Deploy > Run workflow. Give the full id of a commit that you have read. On the branch `staging` it builds and deploys to staging. On `main` it puts a release that ran on staging on production. `docs/runbooks/deploy.md` in the wiki repo has every step.

The database only moves forward: a new file in `migrations/` must also work with the release before it, and an applied file never changes.
