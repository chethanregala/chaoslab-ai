import { createHash } from 'node:crypto';

const httpReasons = new Map([[400, 'invalid-request'], [401, 'authentication'], [403, 'permission'],
  [408, 'http-timeout'], [422, 'invalid-request'], [429, 'rate-limit']]);
const errorCodes = new Set(['invalid_api_key', 'rate_limit_exceeded', 'model_not_found', 'tool_use_failed',
  'invalid_request_error', 'context_length_exceeded', 'server_error']);

export function transportReason(error: unknown) {
  const e = error as { name?: string; code?: string; cause?: { code?: string } } | null;
  const code = e?.cause?.code ?? e?.code ?? '';
  if (e?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'network-timeout';
  if (['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_SOCKET'].includes(code)) return 'connection';
  return 'unknown-transport';
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Only closed labels, integers and a one-way correlation digest may enter the ledger.
export class Observation {
  status: number | null = null;
  providerIdHash: string | null = null;
  providerCode: string | null = null;
  actual: number | null = null;
  quotaValid = false;
  reason = 'accounting';

  private fail(reason: string): never {
    this.reason = reason;
    throw Error('Provider validation failed');
  }

  private quota(response: Response, key: string) {
    const value = response.headers.get(`x-ratelimit-${key}`);
    if (value === null) this.fail('missing-quota');
    if (!/^\d+$/.test(value) || !count(Number(value))) this.fail('invalid-quota');
    return Number(value);
  }

  async inspect(response: Response, model: string) {
    this.status = response.status;
    const id = response.headers.get('x-request-id');
    if (id && /^[\w.-]{1,128}$/.test(id)) this.providerIdHash = createHash('sha256').update(id).digest('hex');
    if (!response.ok) {
      const body = await response.clone().json().catch(() => null);
      const code = body?.error?.code;
      if (errorCodes.has(code)) this.providerCode = code;
      this.fail(httpReasons.get(response.status) ?? (response.status >= 500 ? 'upstream' : 'http-other'));
    }
    const bytes = await response.clone().arrayBuffer();
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { this.fail('invalid-encoding'); }
    let data;
    try { data = JSON.parse(text); }
    catch { this.fail('invalid-json'); }
    if (data?.model !== model) this.fail('invalid-structure');
    if (data.usage == null) this.fail('missing-usage');
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total, completion_tokens_details: details } = data.usage;
    const reasoning = details?.reasoning_tokens;
    if (!count(input) || !count(output) || !count(input + output) ||
        (total !== undefined && total !== input + output) ||
        (reasoning !== undefined && (!count(reasoning) || reasoning > output))) this.fail('invalid-usage');
    this.actual = input + output;
    const requests = this.quota(response, 'remaining-requests');
    const tokens = this.quota(response, 'remaining-tokens');
    const limit = this.quota(response, 'limit-tokens');
    const requestLimit = this.quota(response, 'limit-requests');
    if (!limit || !requestLimit || requests > requestLimit || tokens > limit) this.fail('invalid-quota');
    this.quotaValid = true;
    return { charged: this.actual, requests, tokens, limit };
  }
}
