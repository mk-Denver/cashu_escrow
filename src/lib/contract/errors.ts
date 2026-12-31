/** Wire errors for pontmore/escrow-http@1. Clients branch on `code`. */

export const CONTRACT_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'idempotency_conflict',
  'quote_expired',
  'descriptor_unselectable',
  'invalid_request',
  'unsupported_capability',
  'funding_invalid',
  'rate_limited',
  'unavailable',
  'internal',
] as const;

export type ContractErrorCode = (typeof CONTRACT_ERROR_CODES)[number];

export type ContractErrorBody = {
  code: ContractErrorCode;
  message: string;
  coordination_id: string | null;
  retryable: boolean;
};

const HTTP_STATUS: Record<ContractErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  idempotency_conflict: 409,
  quote_expired: 409,
  descriptor_unselectable: 409,
  invalid_request: 422,
  unsupported_capability: 422,
  funding_invalid: 422,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
};

const RETRYABLE: Record<ContractErrorCode, boolean> = {
  unauthorized: false,
  forbidden: false,
  not_found: false,
  conflict: false,
  idempotency_conflict: false,
  quote_expired: false,
  descriptor_unselectable: false,
  invalid_request: false,
  unsupported_capability: false,
  funding_invalid: false,
  rate_limited: true,
  unavailable: true,
  internal: true,
};

export class ContractError extends Error {
  readonly code: ContractErrorCode;
  readonly coordinationId: string | null;
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    code: ContractErrorCode,
    message: string,
    coordinationId: string | null = null
  ) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.coordinationId = coordinationId;
    this.status = HTTP_STATUS[code];
    this.retryable = RETRYABLE[code];
  }

  body(): ContractErrorBody {
    return {
      code: this.code,
      message: this.message,
      coordination_id: this.coordinationId,
      retryable: this.retryable,
    };
  }
}

export function isContractError(value: unknown): value is ContractError {
  return value instanceof ContractError;
}

export function contractErrorBody(
  code: ContractErrorCode,
  message: string,
  coordinationId: string | null = null
): ContractErrorBody {
  return new ContractError(code, message, coordinationId).body();
}
