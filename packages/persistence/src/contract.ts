export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface StoredRecord {
  readonly id: string;
  readonly value: JsonValue;
}

export interface StorageTransaction {
  get(namespace: string, id: string): Promise<JsonValue | undefined>;
  list(namespace: string): Promise<readonly StoredRecord[]>;
  put(namespace: string, id: string, value: JsonValue): Promise<void>;
  delete(namespace: string, id: string): Promise<boolean>;
}

export interface StorageCapabilities {
  readonly adapter: "sqlite" | "postgres";
  readonly isolation: "serialized-sqlite-writers" | "serializable";
  readonly survivesOrderedRestart: boolean;
}

export interface Persistence {
  readonly capabilities: StorageCapabilities;
  transaction<T>(
    work: (transaction: StorageTransaction) => Promise<T> | T,
  ): Promise<T>;
  close(): Promise<void>;
}

export type PersistenceErrorCode =
  | "conflict"
  | "unavailable"
  | "storage"
  | "commit-unknown"
  | "schema-incompatible"
  | "invalid-use";

export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;

  constructor(
    code: PersistenceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.name = "PersistenceError";
  }
}
