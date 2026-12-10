// The types of the vendored object-inspect (object-inspect.cjs): the options logs.ts and its tests pass.
declare function inspect(
  value: unknown,
  options?: {
    /** How many levels of nesting to render before `[Object]` (5 by default). */
    depth?: number;
    /** Strings longer than this are cut, with a note of how many characters were left out. */
    maxStringLength?: number | null;
    /** Spaces per level, or a tab; nested values go on their own lines. */
    indent?: number | "\t";
    /** Honour a value's own inspect hook (`true`), only its symbol (`"symbol"`), or neither (`false`). */
    customInspect?: boolean | "symbol";
    /** The quote around strings (single by default). */
    quoteStyle?: "single" | "double";
    /** Group a number's digits with `_`. */
    numericSeparator?: boolean;
  },
): string;
export = inspect;
