# Shared persistence context

The application runs related changes through one storage transaction and gives
participating components its transaction handle. Components own their own
records and codecs. A transaction can update workflow state, its resource
record and its audit entry together. A caller knows the operation succeeded
after the adapter confirms commit.

The first adapters use the same small record interface backed by a versioned
SQL schema. A record is addressed by a namespace and an ID. Using JSON text
keeps database drivers from interpreting workflow values such as decimal or
signed 64-bit integers. Namespaces let their owners evolve record layouts.
Lists currently read the whole namespace in ID order. Larger workloads can
motivate indexed queries behind domain-facing interfaces.

The SQLite adapter serializes requests per connection and acquires write access
at the beginning of each transaction. PostgreSQL uses one checked-out client for
the transaction at serializable isolation. Each reports predictable concurrency
failures as conflicts. Callers can decide whether rerunning the complete
operation is safe. An unconfirmed commit must be reconciled by reading state;
silently repeating a change could apply it twice.

Schema initialization and version checking run transactionally under the
appropriate adapter's bootstrap lock. This revision initializes version 1.
A version upgrade must introduce an explicit migration when it first changes
the storage format.

Adapter assumptions and contract test commands are documented in the
[persistence package](../../packages/persistence/README.md).
