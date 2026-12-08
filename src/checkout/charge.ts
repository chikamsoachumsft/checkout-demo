// Charge a card through the gateway with an idempotency key (DEV-145).
import { gatewayCharge, type ChargeResult } from './gateway-mock.js';
import { keyFor, recall, remember } from './idempotency.js';

// In-flight charges keyed by idempotency key. The lock is taken synchronously, before the gateway
// call, so concurrent duplicates share one charge instead of racing past the cache.
const inFlight = new Map<string, Promise<ChargeResult>>();

export function charge(orderId: string, amountCents: number): Promise<ChargeResult> {
  const key = keyFor(orderId, 'charge');
  const cached = recall<ChargeResult>(key);
  if (cached) return Promise.resolve(cached);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const p = gatewayCharge(orderId, amountCents, key)
    .then((result) => {
      remember(key, result);
      return result;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

// TODO(DEV-145): refund() and capture() still call the gateway without a key.
