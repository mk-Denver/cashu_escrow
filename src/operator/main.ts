import 'dotenv/config';

import { createServer } from 'node:http';

import { loadConfig } from '../config/index.ts';
import { createMintCustody } from '../lib/cashu/custody.ts';
import { createRelayClient } from '../lib/pontmore/relay.ts';
import { KIND_COORDINATION_ACTION } from '../lib/pontmore/kinds.ts';
import { createEngine } from '../lib/service/engine.ts';
import {
  createHttpApp,
  readNodeRequest,
  writeNodeResponse,
} from '../lib/service/http.ts';
import { createEncryptedFileStore } from '../lib/store/encrypted.ts';
import { nowSeconds } from '../lib/primitives.ts';
import { ESCROW_NETWORKS } from '../lib/pontmore/descriptor.ts';

const config = loadConfig();
const store = createEncryptedFileStore({
  path: config.custodyStorePath,
  secret: process.env.OPERATOR_NSEC ?? '',
});
const relay = createRelayClient(config.nostrRelays);
const engine = createEngine({
  config: {
    operatorSigner: config.operatorSigner,
    resolverSigner: config.resolverSigner,
    mintUrl: config.mintUrl,
    descriptorDTag: config.descriptorDTag,
    quotePolicy: {
      feesEnabled: config.feesEnabled,
      operatorFeeBps: config.operatorFeeBps,
      operatorMinFeeSats: config.operatorMinFeeSats,
      minCoordinationSats: config.minCoordinationSats,
      refundFeeMode: config.refundFeeMode,
      ttlSeconds: config.quoteTtlSeconds,
      networks: [...ESCROW_NETWORKS],
      networkFeeSats: config.networkFeeSats,
    },
    minLocktimeSeconds: config.minLocktimeSeconds,
    releaseSafetyMarginSeconds: config.releaseSafetyMarginSeconds,
    disputeWindowSeconds: config.disputeWindowSeconds,
  },
  store,
  custody: createMintCustody(config.mintUrl),
  relay,
  now: nowSeconds,
});

const app = createHttpApp({
  engine,
  baseUrl: config.serviceBaseUrl,
  escrowPubkey: config.operatorSigner.pubkey,
  now: nowSeconds,
});

relay.subscribe([{ kinds: [KIND_COORDINATION_ACTION] }], (event) => {
  void engine.observeAction(event);
});

const server = createServer((req, res) => {
  void (async () => {
    const { body, headers } = await readNodeRequest(req);
    const response = await app.handle({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers,
      body,
    });
    writeNodeResponse(res, response);
  })();
});

server.listen(config.listenPort, config.listenHost, () => {
  console.log(
    `cashu escrow listening on ${config.listenHost}:${config.listenPort}`
  );
  console.log(`service base URL ${config.serviceBaseUrl}`);
});
