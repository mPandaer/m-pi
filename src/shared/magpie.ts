export interface MagpieStatus {
  configured: boolean;
  pageReachable: boolean;
  gatewayReachable: boolean;
  version?: string;
  proxyListening: boolean;
  /** models.json 里除 magpie 以外的供应商数量。 */
  foreignProviders: number;
  embedUrl?: string;
  notice?: string;
}
