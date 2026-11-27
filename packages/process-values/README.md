# Process values

The library decodes typed JSON values using the schema of a model version.
String and boolean values use their corresponding JSON types. Long and
decimal values use strings and are decoded without a JavaScript Number
conversion. A data object omits unbound fields and rejects explicit null,
unknown fields, and values that do not match the declared type.

Long supports the signed 64-bit XML Schema range and uses bigint in
TypeScript. Decimal accepts [XML Schema decimal lexical forms](https://www.w3.org/TR/xmlschema11-2/#decimal)
without exponents. Leading and trailing XML whitespace is ignored for numbers.
Encoding normalizes signs and leading zeros, strips non-significant trailing
fractional zeros, and uses plain notation without an exponent. Decimal
equality compares numeric values independently of the input scale.

Numeric input is limited to 1,024 code units. A normalized decimal may have
up to 128 integer digits and 128 fractional digits. These are implementation
limits and apply to arithmetic results as well as decoded values. Mixed
long and decimal operands promote to decimal. Addition, subtraction, and
multiplication are exact. Long division requires an integral result.
Decimal division requires an exact quotient within the supported scale or
an explicit rounding instruction. HALF_UP rounds ties away from zero and
HALF_EVEN rounds ties to the even neighbor. Division by zero and overflow
are reported as errors.

The implementation relies on [big.js](https://mikemcl.github.io/big.js/) for
exact decimal operations and rounding. Exact division checks the calculated
quotient by multiplying it by the divisor. The tests exercise boundary
conditions and published behavior. They do not prove the library or the
external decimal implementation.
