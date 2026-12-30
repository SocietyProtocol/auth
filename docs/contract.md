# Contract between the login service and the wiki

The wiki reaches the login service only at `AUTH_ORIGIN`, over HTTPS, without following redirects. They share no code, database or network.

`contracts/outpost-wiki.json` holds the values below, one full example of each message with its EIP-712 hash, and one example sign request. `docs/login-contract.json` in the wiki repo has the same bytes. The addresses in it are placeholders that the tests replace.

## Sign-in

| Part         | Value                                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery    | `GET /.well-known/openid-configuration`. The issuer is exactly the origin of `AUTH_ORIGIN`                                                                        |
| Paths        | `/auth`, `/token`, `/me`, `/jwks`, `/session/end`. The forum's plugin has `/auth`, `/token` and `/jwks` built in                                                  |
| Clients      | `outpost-wiki` with `/auth/callback`, `outpost-forum` with `/auth/siwe/callback`                                                                                  |
| Flow         | Code only, PKCE with S256 required, `client_secret_basic`, scope `openid profile`, `state` and `nonce`                                                            |
| ID token     | RS256. `sub` is the checksummed wallet address, and its form never changes. Optional: `name`, `preferred_username` (ENS), `picture`                               |
| Access token | Lasts as long as the login: 30 days at most, 24 hours for contract wallets. The login also ends after 14 days without use                                         |
| `GET /me`    | 200 with `sub`. 401 with a `WWW-Authenticate` challenge once the login has ended, and only that ends the wiki's session. Any other answer means "could not check" |
| Sign-out     | `/session/end` with `client_id` and `post_logout_redirect_uri` = `<wiki origin>/`, without `id_token_hint`                                                        |

## Sign requests

All need `Authorization: Basic` with the id and secret of the client, otherwise 401.

`POST /api/sign-requests`, JSON, at most 16 KB:

```
{ actor, typedData, summary: { title, lines: [{ label, value }], detailsUrl? }, returnUrl, expiresAt }
```

- `returnUrl` and `detailsUrl` are on the client's own origin. `expiresAt` is an ISO time, at most 24 hours ahead, with one minute for clocks.
- The title has up to 200 characters. Up to 50 lines, each with a label up to 100 and a value up to 2000.
- Answer: 201 `{ id, url }`, with `url` = `<AUTH_ORIGIN>/sign/<id>`.
- 400 for wrong content, 413 too large, 415 not JSON, 429 after 60 for one wallet or 300 for the client in ten minutes.

`GET /api/sign-requests/<id>`: 200 `{ id, actor, signature | null, signedAt | null, expiresAt }`. 404 when it is unknown or belongs to another client.

The service cannot check that the plain lines match the message, so it shows both.

## Messages the wiki may ask for

Domain `{ name: "Society Protocol Wiki", version: "1", chainId }`, and exactly these fields in this order:

| Type             | Fields                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `SubmitProposal` | `repo` string, `proposal` string, `baseCommit` string, `filesHash` bytes32, `nonce` bytes32, `expiry` uint48  |
| `MergeProposal`  | `repo` string, `proposal` string, `headCommit` string, `resultHash` bytes32, `nonce` bytes32, `expiry` uint48 |
| `AdminAction`    | `action` string, `details` string, `nonce` bytes32, `expiry` uint48                                           |

Anything more, less or different gets 400. The wiki checks the signature again itself before it acts.

## Pictures

`GET /avatar/<address>`: 200 with an image, 404 without one, 429 after 600 for one visitor in ten minutes. The wiki's server sends its Basic header and `outpost-visitor: <address of the visitor>`. An `Authorization` header that is not the wiki's gets 401. Without that header, `outpost-visitor` is ignored.

## Health

`/healthz` and `/readyz` answer 200. `/readyz` answers 503 without its database.

## What the wiki's tests use from a checkout of this repo

- `dist/migrate.js` with `APP_ENV` and `AUTH_OWNER_DATABASE_URL`
- `dist/main.js` with the settings in `infra/release/settings.txt`, and `PORT` and `TRUSTED_PROXIES`
- `infra/release`, `infra/release.Dockerfile`, `infra/github` and the `Dockerfile`, for the rehearsals
- `contracts/outpost-wiki.json`

## Tests

Here `test/contract.test.ts` drives the real service over HTTPS with the values in the file. In the wiki `packages/access/test/login-contract.test.ts` checks that its messages and their hashes are those in the file, and `pnpm verify` there compares the two files and runs both services together. GitHub has no access to both repos at once, so nothing there compares them.

## Changing it

Only add. Never change or remove something in use. A change goes into both files. Deploy this service first: it must always work with the versions of the wiki and the forum that are live.
