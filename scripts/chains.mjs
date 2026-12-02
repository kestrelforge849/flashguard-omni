import { defineChain } from 'viem';

export const reactiveLasna = defineChain({
  id: 5318007,
  name: 'Reactive Lasna Testnet',
  nativeCurrency: { name: 'lREACT', symbol: 'lREACT', decimals: 18 },
  rpcUrls: {
    default: { http: [process.env.LASNA_RPC || 'https://lasna-rpc.rnk.dev/'] },
  },
  blockExplorers: {
    default: { name: 'Reactscan', url: 'https://lasna.reactscan.net' },
  },
});
