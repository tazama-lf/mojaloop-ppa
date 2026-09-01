export interface MtlsConfig {
  /** PPA's own server certificate (PEM), presented to connecting clients. */
  certPath: string;
  /** PPA's server private key (PEM). */
  keyPath: string;
  /** CA (or single leaf cert) MLA's client certificate must chain to. Allow-list of exactly one entry, per US-PPA-01. */
  caPath: string;
}

export interface Configuration {
  functionName: string;
  nodeEnv: string;
  host: string;
  port: number;
  logLevel: string;
  logPretty: boolean;
  mtls: MtlsConfig;
}
