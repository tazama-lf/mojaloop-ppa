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
  /**
   * Dev-only escape hatch: serves plain HTTP instead of mTLS, so tools like a
   * browser (Swagger UI) that can't easily present a client cert can reach
   * the server. This drops mTLS for every route, not just /documentation -
   * there is no per-route TLS. Refused at boot outside `nodeEnv !== 'dev'`.
   */
  docsInsecureHttp: boolean;
}
