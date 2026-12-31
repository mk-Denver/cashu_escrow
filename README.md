# cashu_escrow

A Cashu escrow operator for [Pontmore](https://github.com/pontmore/protocol)
that implements the common service contract `pontmore/escrow-http@1`.

The operator validates PIP-02 coordinations for `pontmore/swap@1`, issues
signed exact quotes, locks Cashu tokens with NUT-11 P2PK, and completes
settlement or refund only by publishing `core/settle` or `core/refund`.
A generic client such as Pontpay can select this escrow from its PIP-01
descriptor and call the HTTPS operations relative to `service.base_url`.

## Development

Requires Node 22 (see `.nvmrc`).

```bash
nvm use
npm install
npm run typecheck
npm test
npm run lint
npm run format
npm run build
```

`npm test` runs local unit tests with synthetic identities, a fake mint, and
an in-memory relay. The integration suite is reserved for local Docker
services.

Keep `.env` and runtime custody data out of Git.

## Run locally

1. Copy the example environment and fill in two distinct `nsec` values:

```bash
cp .env.example .env
```

2. Start a local relay and a local Nutshell mint (FakeWallet Lightning
   backend). A public test mint also works if `MINT_URL` points at it.

```bash
# relay
docker run -p 7000:8080 scsibug/nostr-rs-relay

# mint (Nutshell, fake Lightning backend)
docker run -d -p 3338:3338 \
  -e MINT_BACKEND_BOLT11_SAT=FakeWallet \
  -e MINT_LISTEN_HOST=0.0.0.0 \
  -e MINT_LISTEN_PORT=3338 \
  -e MINT_PRIVATE_KEY=TEST_PRIVATE_KEY \
  cashubtc/nutshell:latest poetry run mint
```

3. Start the escrow HTTP service:

```bash
npm start
```

The process listens on `LISTEN_HOST`:`LISTEN_PORT` (default
`127.0.0.1:8787`) and serves `pontmore/escrow-http@1` at
`SERVICE_BASE_URL`. The previous `/v1` API and
`openapi/escrow-v1.json` remain available at
`{SERVICE_BASE_URL}/v1`. Point Pontpay at the contract base URL, or
publish the descriptor so the client can discover it:

```bash
npm run publish:descriptor
npm run publish:agent
npm run publish:profile
```

Public reads, no NIP-98:

- `GET {SERVICE_BASE_URL}/interface`
- `GET {SERVICE_BASE_URL}/openapi.json`

Every other baseline operation requires
`Authorization: Nostr <base64 kind-27235 event>`.

### Environment

| Variable                                                                          | Purpose                                                                                                    |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `NOSTR_RELAYS`                                                                    | Comma-separated `ws(s)` relays used to publish PIP-02 actions and discovery events                         |
| `OPERATOR_NSEC`                                                                   | Escrow identity; signs quotes, `core/secure`, `core/settle`, `core/refund`, and the descriptor             |
| `RESOLVER_NSEC`                                                                   | Distinct resolver identity bound as `core/resolver`                                                        |
| `MINT_URL`                                                                        | Cashu mint. HTTPS anywhere; HTTP only on loopback                                                          |
| `DESCRIPTOR_D_TAG`                                                                | PIP-01 addressable `d` tag                                                                                 |
| `DESCRIPTOR_TTL_SECONDS`                                                          | Descriptor lifetime                                                                                        |
| `SERVICE_BASE_URL`                                                                | Operation prefix advertised as `service.base_url`. HTTPS in production; HTTP on loopback for local Pontpay |
| `SCHEMA_URL`                                                                      | OpenAPI URL advertised as `service.schema.url`, typically `{SERVICE_BASE_URL}/openapi.json`                |
| `LISTEN_HOST` / `LISTEN_PORT`                                                     | Bind address for the HTTP server                                                                           |
| `FEES_ENABLED`, `OPERATOR_FEE_BPS`, `OPERATOR_MIN_FEE_SATS`                       | Quote fee policy. Exact amounts are signed into each quote                                                 |
| `MIN_COORDINATION_SATS`                                                           | Minimum quoted amount                                                                                      |
| `NETWORK_FEE_SATS`                                                                | Network fee included when the payout capability is `pontmore/payout-bolt11@1`                              |
| `QUOTE_TTL_SECONDS`                                                               | Quote expiry                                                                                               |
| `MIN_LOCKTIME_SECONDS`, `RELEASE_SAFETY_MARGIN_SECONDS`, `DISPUTE_WINDOW_SECONDS` | NUT-11 lock timing                                                                                         |
| `CUSTODY_STORE_PATH`                                                              | Encrypted local custody store                                                                              |

`.env.example` lists every value. Production descriptors must advertise
`https://` URLs. Loopback HTTP is accepted so a local mint and a local
Pontpay instance can talk to this operator without a public certificate.

## Contract advertisement

The published descriptor advertises:

- `service.contract`: `pontmore/escrow-http@1`
- `service.auth`: `nip98`
- required capabilities: `pontmore/escrow-http@1`, `pontmore/quote@1`,
  `pontmore/funding-cashu-p2pk@1`, `pontmore/payout-cashu-p2pk@1`
- optional capabilities: `pontmore/payout-bolt11@1`,
  `pontmore/coordination-relay@1`

The published descriptor keeps the previous `version`, `escrow_type`,
`networks`, `expires_at`, `service.schema`, `d` tag, and
`pontmore-network:` tags, and adds the contract fields. Schema-only
descriptor revisions already pinned by a coordination remain valid.

Funding instructions are NUT-11 P2PK locks. The Bitcoin provider first
sets a refund target with `PUT /coordinations/{id}/refund-target`, then
submits the locked token to `POST /coordinations/{id}/funding`. Recovery
returns the refund or original token on `GET /coordinations/{id}/recovery`.
Accepting participants can retrieve a quote with `GET /quotes/{digest}`.

The previous provider-specific API stays at `/v1`: `POST /v1/quotes`,
funding instructions, funding, payout, status, refund pickup, and
`GET /v1/openapi.json`.

## Protocol fixtures

[Vectors](vectors/README.md) are signed example histories with expected
results, loaded by the unit suite. They exercise settlement, refunds,
authorization, coordination and descriptor expiry, forks, and malformed
input. Regenerate them with `npm run vectors:build`. They are public-chain
test data, not Cashu custody tests, production events, or proof of
independent interoperability.

## Scripts

| Command                                 | What it does                               |
| --------------------------------------- | ------------------------------------------ |
| `npm start`                             | run the HTTPS/JSON escrow service          |
| `npm run typecheck`                     | `tsc` over `src`, `scripts` and `tests`    |
| `npm test`                              | unit tests (vitest) — no network           |
| `npm run test:integration`              | tagged suite against local Docker services |
| `npm run lint` / `npm run lint:fix`     | eslint                                     |
| `npm run format` / `npm run format:fix` | prettier                                   |
| `npm run build`                         | compile to `dist/`                         |
| `npm run vectors:build`                 | regenerate the deterministic JSON fixtures |
| `npm run publish:descriptor`            | publish and verify the escrow descriptor   |
| `npm run publish:agent`                 | publish and verify the Agent definition    |
| `npm run publish:profile`               | publish and verify the kind-0 profile      |

The publisher scripts read `.env`. Each script reads its event back from
the configured relay and fails if the stored event does not validate.

## Fees and expiry

PIP-01 has no descriptor-level pricing policy. This service issues a
signed, expiring `pontmore/escrow-http@1` quote with exact amounts and
binds it through the coordination root's `commitments.quote` entry.

Cashu NUT-11 locktime expiry makes the refund-key spending path available
at the mint. It does not authorize or publish a Pontmore `core/refund`. A
public refund requires `core/authorize_refund` or a valid dispute
resolution effect of `authorize_refund`. After locktime, the Bitcoin
provider may retrieve the original token as `expiry_recovery` material.

## References

- [Pontmore PIP-00, PIP-01, PIP-02, swap profile, and escrow-http@1](https://github.com/mk-Denver/protocol)
- [Cashu client](https://github.com/cashubtc/cashu-ts)
- [Nutshell mint](https://github.com/cashubtc/nutshell)

## License

MIT — see [LICENSE](LICENSE).
