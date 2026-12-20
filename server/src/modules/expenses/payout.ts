/** How an expense gets paid back. Only a manual provider exists: an admin pays outside OMZ and records it. */

export interface PayoutRequest {
  id: string;
  amount: string;
  currency: string;
  reference: string | null;
}

export interface PayoutProvider {
  /** The provider name stored with the payout. */
  readonly id: string;
  /** Pays the expense, or records that it was paid; answers the reference to keep. */
  pay(request: PayoutRequest): Promise<{ reference: string | null }>;
}

/** Records a payment made elsewhere, with the reference the admin gives. */
export const manualProvider: PayoutProvider = {
  id: "manual",
  pay: (request) => Promise.resolve({ reference: request.reference }),
};

const PROVIDERS = new Map<string, PayoutProvider>([[manualProvider.id, manualProvider]]);

export function providerOf(id: string): PayoutProvider | undefined {
  return PROVIDERS.get(id);
}
