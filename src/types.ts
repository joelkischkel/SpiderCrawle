export type JSONSchema = Record<string, any>;

export interface SiteProfile {
  name: string;
  /** App page to open; in-page calls run from a tab on this origin. */
  startUrl: string;
  /** Host suffixes (host or host:port) whose calls are captured and allowed at runtime. */
  apiHosts: string[];
  browser: {
    mode: "persistent" | "cdp";
    cdpUrl?: string;
    /** Launch the persistent profile headless for runtime calls once you are logged in. */
    runtimeHeadless: boolean;
  };
  executionMode: "in-page" | "direct";
  /** Site-level write switch. Writes also need the operation enabled during review. */
  writesEnabled: boolean;
  /** Above this many enabled operations only the discovery tools are listed. */
  typedToolsMax: number;
  rateLimit: { perSecond: number; burst: number };
  /** Tool results above this size are truncated with a summary of the shape. */
  maxResultChars: number;
}

export interface Exchange {
  id?: number;
  captureId: number | null;
  ts: number;
  method: string;
  url: string;
  host: string;
  path: string;
  reqHeaders: Record<string, string>;
  reqBody: string | null;
  status: number;
  respHeaders: Record<string, string>;
  respBody: string | null;
  respTruncated: boolean;
  /** The body is base64 of binary bytes (protobuf, msgpack...), not text. */
  reqBinary?: boolean;
  respBinary?: boolean;
  pageUrl: string | null;
  uiContext: string | null;
  resourceType: string;
}

export type CrudRole = "list" | "get" | "create" | "update" | "delete" | "action";

export interface Param {
  name: string;
  in: "path" | "query";
  required: boolean;
  schema: JSONSchema;
  description?: string;
  /** OData key or function-parameter literal type, e.g. Edm.String; the executor quotes the value. */
  odataLiteral?: string;
}

export interface Pagination {
  style: "page" | "offset" | "cursor" | "odata";
  params: Record<string, string>;
  nextField?: string;
}

export interface GraphQLInfo {
  operationName: string | null;
  operationType: "query" | "mutation" | "subscription";
  query: string | null;
  persistedHash: string | null;
  transport: "POST" | "GET";
  /** Query text found in the app's bundle for a persisted query; documentation only, never sent. */
  recoveredQuery?: string;
}

export interface Operation {
  opId: string;
  method: string;
  /** Origin, e.g. https://api.example.com */
  server: string;
  /** Path template, e.g. /api/orders/{orderId} */
  path: string;
  summary: string;
  description: string;
  params: Param[];
  requestBody?: { contentType: string; schema: JSONSchema; required: boolean };
  responses: Record<string, { description: string; contentType?: string; schema?: JSONSchema }>;
  crud: { resource: string; role: CrudRole; action?: string; readOnly: boolean };
  authProfile: string;
  destructive: boolean;
  enabled: boolean;
  observed: {
    samples: number;
    firstSeen: string | null;
    lastSeen: string | null;
    statuses: number[];
    source: "traffic" | "odata-metadata" | "graphql-introspection" | "published-openapi" | "js-bundle";
  };
  uiContext: string[];
  idFlow: string[];
  pagination?: Pagination;
  graphql?: GraphQLInfo;
  odata?: { version: "2" | "4"; entitySet?: string; tunnelMethod?: string };
  /** Accepts an If-Match header (ETag concurrency). */
  ifMatch?: boolean;
  /** Fields set by hand during review that a re-learn keeps. */
  locked?: { name?: boolean; description?: boolean; destructive?: boolean };
}

export interface AuthProfile {
  id: string;
  host: string;
  /** First path segment the profile covers, e.g. /api. One host often serves several APIs. */
  pathPrefix: string;
  bearer?: { header: string; scheme: string; jwt: boolean };
  cookies: string[];
  cookiesRequired?: boolean;
  csrf?: {
    header: string;
    source: "handshake" | "cookie" | "meta" | "wire";
    cookieName?: string;
    fetchUrl?: string;
  };
  /** Non-secret headers the front-end always sends (tenant, accept, x-requested-with...). */
  staticHeaders: Record<string, string>;
  /** Secret headers whose values are taken from the live session at call time. */
  wireHeaders: string[];
  minimized?: boolean;
}

export interface SiteSpec {
  site: string;
  ops: Operation[];
  authProfiles: AuthProfile[];
}
