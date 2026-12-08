---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 5): The Target Runtime for Transpiled Code"
description: "Why transpiled Java needs a target runtime: dynamic string-number values, pass-by-reference cells, candidate decoupling, and automated stub generation."
pubDate: 2026-11-25
weight: 1
tags: ["Compiler", "Transpiler", "Architecture", "Java", "Runtime", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 5): The Target Runtime for Transpiled Code"
---

When engineers think about writing a transpiler, they usually picture the front end: lexing source text, parsing it into an Abstract Syntax Tree (AST), and printing equivalent Java statements.

In reality, parsing and AST transformations are only half the work.

A transpiler without a runtime library is an engine without a chassis. When migrating code between languages with very different execution models, you quickly realize that :h[**you cannot translate source syntax directly into bare target-language primitives**].

UniBasic and Java sit on opposite ends of the language spectrum. UniBasic is dynamically typed, uses 1-based indexing, passes all subroutine arguments by reference, stores nested data inside dynamic strings separated by ASCII delimiter bytes, and includes hundreds of built-in functions. Java is statically typed, uses 0-based indexing, passes references by value, and relies on immutable strings and strongly typed objects.

To bridge this gap, the generated Java code relies on a dedicated target runtime library: an execution layer that handles UniBasic's dynamic typing, delimiter-aware strings, and built-in functions in Java.

In this article, we cover why generated code needs a target runtime, how `UnibasicValue` preserves UniBasic behavior, how runtime calls flow through the pipeline, why hardcoding runtime calls inside AST transformers causes problems, and how candidate records enable contract-first development and automated stub generation.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 5 of 7):</strong> In <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a>, we laid out the 7-stage pipeline, and in <a href="/en/blog/inside_a_transpiler_foundations/" class="underline text-zinc-800 hover:text-black">Part 4: Foundations</a>, we saw how Contract-First runtime stubs prevent drift between transpiler and runtime modules. This installment opens up the target runtime itself, covering <code class="font-mono text-zinc-800">UnibasicValue</code>, runtime call candidates, and automated stub generation (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Why the Transpiler Needs a Target Runtime

To see why a runtime library is necessary, look at a simple UniBasic statement:

```basic
RECORD<1, 2> = "PROCESSED"
```

In UniBasic, `RECORD` is not a class instance or a two-dimensional matrix. It is a flat string whose dimensions are separated by invisible control characters such as Attribute Marks (`@AM`, ASCII 254) and Value Marks (`@VM`, ASCII 253).

The statement above extracts the first attribute of `RECORD`, finds its second value, replaces that value with `"PROCESSED"`, and expands delimiters automatically if the record does not already have enough attributes.

If the transpiler emitted bare Java for this single assignment, every field access would expand into dozens of lines of delimiter splitting, bounds checks, empty-element padding, and string rebuilding. That would bloat the generated code and hurt JVM optimizations.

Instead, the transpiler turns that assignment into a single runtime call:

```java
record = UnibasicRuntime.set(record, UnibasicValue.from(1), UnibasicValue.from(2), UnibasicValue.from("PROCESSED"));
```

The runtime library handles the complexity, keeping the generated Java clean, readable, and idiomatic.

### Type Binding: Syntax Anchors Over Guessing Types

When engineers build a transpiler for a dynamic language, the first instinct is often static type inference: *can we analyze assignments, deduce that `X` is an integer, and emit a native `int x`?*

In UniBasic, guessing static types breaks down quickly because variables change type at runtime:

```basic
RATE = 15          ; * Integer on line 10
RATE = "EXEMPT"    ; * String on line 85
RATE<1, 2> = 450   ; * Delimited dynamic array on line 120
```

If the transpiler guesses `int rate`, line 85 fails to compile. If it guesses `String rate`, line 10 loses arithmetic and line 120 fails. Using dataflow analysis to guess types across dynamic assignments creates fragile type assumptions and widespread compile errors.

Instead of guessing types, our transpiler uses a deterministic rule: **type binding** (implemented during Semantic Analysis by `TypeBindingCollector`).

The difference is simple:
* **Type guessing asks:** *"What value might this variable hold at runtime?"* (Fragile)
* **Syntax anchoring asks:** *"Did the code include an explicit syntax marker for this variable?"* (Deterministic)

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
The Two Pillars of Type Binding
</div>
<div class="p-5 sm:p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-900/60 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-zinc-500 uppercase tracking-wider mb-1">Pillar 1</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">The Universal Default (UnibasicValue)</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed mb-3">
Plain assignments (<code class="font-mono text-zinc-800 dark:text-zinc-200">X = 100</code>, <code class="font-mono text-zinc-800 dark:text-zinc-200">TOTAL = "0"</code>) are never recorded in the symbol table. Absence in the table implicitly binds the identifier to <code class="font-mono text-zinc-800 dark:text-zinc-200">UnibasicValue</code>.
</p>
<div class="space-y-1 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 bg-white/80 dark:bg-zinc-950/80 p-2.5 rounded border border-zinc-200 dark:border-zinc-800">
<div><span class="text-zinc-400">Covers:</span> Numbers, Strings, Booleans</div>
<div><span class="text-zinc-400">Handles:</span> File descriptors, Select lists</div>
<div><span class="text-zinc-400">Arrays:</span> Dynamic multi-value strings (<span class="text-sky-600 dark:text-sky-400">@AM</span>, <span class="text-sky-600 dark:text-sky-400">@VM</span>)</div>
</div>
</div>
<div class="mt-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-500 font-medium">
Strategy: Zero symbol table overhead
</div>
</div>

<div class="rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/40 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-indigo-700 dark:text-indigo-400 uppercase tracking-wider mb-1">Pillar 2</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Syntactic Anchors (Array Types)</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed mb-3">
Non-default types are registered only when explicitly anchored by language syntax. No heuristic guesses: if a keyword anchors an array, SEMA binds it to a Java array type.
</p>
<div class="space-y-1.5 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 bg-white/80 dark:bg-zinc-950/80 p-2.5 rounded border border-indigo-100 dark:border-indigo-900/50">
<div><span class="text-indigo-600 dark:text-indigo-400 font-semibold">DIM A(10)</span> &rarr; UnibasicValue[]</div>
<div><span class="text-indigo-600 dark:text-indigo-400 font-semibold">DIM M(10, 20)</span> &rarr; UnibasicValue[][]</div>
<div><span class="text-indigo-600 dark:text-indigo-400 font-semibold">SUBROUTINE(MAT A)</span> &rarr; UnibasicValue[]</div>
</div>
</div>
<div class="mt-3 pt-2 border-t border-indigo-200 dark:border-indigo-900/50 font-mono text-[11px] text-indigo-700 dark:text-indigo-400 font-medium">
Strategy: Deterministic syntax anchors
</div>
</div>
</div>
</div>

Consider how this works in subroutine declarations. When the transpiler sees:

```basic
SUBROUTINE PROCESS.ORDER(MAT INVENTORY, ORDER.ID, STATUS)
```

The transpiler does not scan the subroutine body to guess parameter types. The `MAT` keyword gives a clear syntax anchor:
* `INVENTORY` is prefixed with `MAT`, so `TypeBindingCollector` binds it as a dimensioned array (`UnibasicValue[]`).
* `ORDER.ID` and `STATUS` have no anchors, so they stay the default `UnibasicValue`.

The emitted Java method signature is immediately deterministic:

```java
public void processOrder(UnibasicValue[] inventory, UnibasicValue orderId, UnibasicValue status)
```

Here is the complete set of syntax anchors:

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
The Anchor Decision Matrix
</div>
<div class="overflow-x-auto">
<table class="w-full text-left border-collapse text-xs">
<thead>
<tr class="border-b border-zinc-200 bg-zinc-50/50 dark:border-zinc-800 dark:bg-zinc-900/50 text-[11px] font-semibold text-zinc-500 uppercase tracking-wider">
<th class="py-3 px-4">UniBasic Construct</th>
<th class="py-3 px-4">Syntactic Anchor</th>
<th class="py-3 px-4">Emitted Java Type</th>
<th class="py-3 px-4">Binding Rationale</th>
</tr>
</thead>
<tbody class="divide-y divide-zinc-200 dark:divide-zinc-800 text-zinc-700 dark:text-zinc-300">
<tr class="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/40 transition-colors">
<td class="py-3 px-4 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">TOTAL = 0</td>
<td class="py-3 px-4 whitespace-nowrap">
<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">None (Default)</span>
</td>
<td class="py-3 px-4 whitespace-nowrap">
<code class="font-mono text-emerald-700 dark:text-emerald-400 font-semibold">UnibasicValue</code>
</td>
<td class="py-3 px-4 text-zinc-600 dark:text-zinc-400">
Dynamic scalar or multi-value record; no symbol table registration required.
</td>
</tr>
<tr class="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/40 transition-colors">
<td class="py-3 px-4 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">DIM ITEMS(50)</td>
<td class="py-3 px-4 whitespace-nowrap">
<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-900/50">DIM (1 bound)</span>
</td>
<td class="py-3 px-4 whitespace-nowrap">
<code class="font-mono text-indigo-700 dark:text-indigo-400 font-semibold">UnibasicValue[]</code>
</td>
<td class="py-3 px-4 text-zinc-600 dark:text-zinc-400">
Fixed-size one-dimensional dimensioned array.
</td>
</tr>
<tr class="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/40 transition-colors">
<td class="py-3 px-4 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">DIM GRID(10, 20)</td>
<td class="py-3 px-4 whitespace-nowrap">
<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-900/50">DIM (2 bounds)</span>
</td>
<td class="py-3 px-4 whitespace-nowrap">
<code class="font-mono text-indigo-700 dark:text-indigo-400 font-semibold">UnibasicValue[][]</code>
</td>
<td class="py-3 px-4 text-zinc-600 dark:text-zinc-400">
Fixed-size two-dimensional dimensioned array.
</td>
</tr>
<tr class="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/40 transition-colors">
<td class="py-3 px-4 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">SUBROUTINE EXEC(MAT A, B)</td>
<td class="py-3 px-4 whitespace-nowrap">
<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400 border border-amber-200 dark:border-amber-900/50">MAT parameter</span>
</td>
<td class="py-3 px-4 whitespace-nowrap">
<div><code class="font-mono text-indigo-700 dark:text-indigo-400 font-semibold">A: UnibasicValue[]</code></div>
<div class="mt-0.5"><code class="font-mono text-emerald-700 dark:text-emerald-400 font-semibold">B: UnibasicValue</code></div>
</td>
<td class="py-3 px-4 text-zinc-600 dark:text-zinc-400">
<code class="font-mono text-[11px]">MAT</code> explicitly anchors <code class="font-mono text-[11px]">A</code> as an array reference; unadorned parameters default to dynamic value.
</td>
</tr>
<tr class="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/40 transition-colors">
<td class="py-3 px-4 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">MATPARSE ITEMS FROM STR</td>
<td class="py-3 px-4 whitespace-nowrap">
<span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-400 border border-sky-200 dark:border-sky-900/50">MATPARSE statement</span>
</td>
<td class="py-3 px-4 whitespace-nowrap">
<code class="font-mono text-indigo-700 dark:text-indigo-400 font-semibold">UnibasicValue[]</code>
</td>
<td class="py-3 px-4 text-zinc-600 dark:text-zinc-400">
Matrix parsing statement anchors destination identifier as a dimensioned array.
</td>
</tr>
</tbody>
</table>
</div>
</div>

By using syntax anchors instead of type guessing, the transpiler guarantees predictable Java compilation while keeping full runtime compatibility with UniBasic.

---

## Inside `UnibasicValue`

Because almost every UniBasic variable binds to `UnibasicValue`, this single class carries UniBasic's dynamic rules. Instead of keeping separate `String` and `BigDecimal` fields that can drift out of sync, `UnibasicValue` stores one `String content` (`null` until assigned, which reads as `""` everywhere) and interprets it on demand:

```java
// Note: Helper normalization and division methods trimmed for brevity
public class UnibasicValue {
    private static final Pattern NUMERIC_TEXT = Pattern.compile("[+-]?(\\d+\\.?\\d*|\\.\\d+)");
    private String content; // null while unassigned

    public UnibasicValue add(UnibasicValue arg) {
        return from(numericValueOf(content()).add(numericValueOf(normalize(arg))));
    }

    private int compareTo(UnibasicValue arg) {
        String ownContent = content();
        String otherContent = normalize(arg);
        if (isNumeric(ownContent) && isNumeric(otherContent)) {
            return new BigDecimal(ownContent).compareTo(new BigDecimal(otherContent));
        }
        return ownContent.compareTo(otherContent);
    }

    public boolean isTruthy() {
        String ownContent = content();
        if (isNumeric(ownContent)) {
            return new BigDecimal(ownContent).signum() != 0;
        }
        return !ownContent.isEmpty();
    }

    public void set(UnibasicValue arg) {
        content = normalize(arg);
    }
}
```

Four UniBasic behaviors fall directly out of this compact design:

* **String-number duality with exact `BigDecimal` math:** Arithmetic coerces empty or non-numeric strings to `0` (`add`, `subtract`, `multiply`, with `divide` rounding half-up to four decimal places to match UniBasic's default `PRECISION`).
* **Numeric vs. lexicographic comparisons:** If both operands match `NUMERIC_TEXT`, `compareTo` compares them numerically (`"007"` equals `7`); otherwise it compares strings directly (`""` does *not* equal `0`).
* **UniBasic truthiness (`isTruthy`):** Non-zero numbers (`"1"`, `"-3"`) and non-empty strings (`"ABC"`) are truthy; `0`, `"0.0"`, and `""` are falsy.
* **Pass-by-reference mutation (`set`):** Assigning to a subroutine parameter mutates `content` inside the shared `UnibasicValue` instance in place rather than rebinding a local Java reference, keeping changes visible outside the subroutine.

---

## Three Ways the Transpiler Emits Runtime Calls

Not all runtime calls work the same way. Depending on how a UniBasic construct is parsed and executed, the transpiler emits runtime calls in three ways:

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
The Three Modalities of Runtime Calls
</div>
<div class="p-5 sm:p-6 grid grid-cols-1 md:grid-cols-3 gap-4">
<div class="rounded-lg border border-sky-200 bg-sky-50/50 p-4 dark:border-sky-900/60 dark:bg-sky-950/40 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-sky-700 dark:text-sky-400 uppercase tracking-wider mb-1">Modality 1</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Built-in Functions</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed mb-3">
Parsed as <code class="font-mono text-zinc-800 dark:text-zinc-200">Expression.FunctionCall</code>. Mapped via static lookup table to runtime utility methods.
</p>
<div class="space-y-1 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 bg-white/70 dark:bg-zinc-900/80 p-2.5 rounded border border-sky-100 dark:border-sky-900/40 overflow-hidden">
<div><span class="text-zinc-400">Source:</span> DCOUNT(REC, ",")</div>
<div class="text-zinc-400">Target:</div>
<div class="pl-2 leading-snug text-sky-900 dark:text-sky-300">
UnibasicRuntime<br/>
&nbsp;&nbsp;.countDelimitedValues(...)
</div>
</div>
</div>
<div class="mt-3 pt-2 border-t border-sky-200 dark:border-sky-900/50 font-mono text-[11px] text-sky-700 dark:text-sky-400 font-semibold">
Mechanism: RuntimeCallMappings
</div>
</div>

<div class="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/40 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider mb-1">Modality 2</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Value Operations</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed mb-3">
Dynamic operations between values bound to <code class="font-mono text-zinc-800 dark:text-zinc-200">UnibasicValue</code>. Emitted as instance method calls.
</p>
<div class="space-y-1 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 bg-white/70 dark:bg-zinc-900/80 p-2.5 rounded border border-emerald-100 dark:border-emerald-900/40 overflow-hidden">
<div><span class="text-zinc-400">Source:</span> "100" + 5</div>
<div class="text-zinc-400">Target:</div>
<div class="pl-2 leading-snug text-emerald-900 dark:text-emerald-300">
UnibasicValue.from("100")<br/>
&nbsp;&nbsp;.add(UnibasicValue.from(5))
</div>
</div>
</div>
<div class="mt-3 pt-2 border-t border-emerald-200 dark:border-emerald-900/50 font-mono text-[11px] text-emerald-700 dark:text-emerald-400 font-semibold">
Mechanism: UnibasicValueCalls
</div>
</div>

<div class="rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/40 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-indigo-700 dark:text-indigo-400 uppercase tracking-wider mb-1">Modality 3</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Language Statements</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed mb-3">
First-class statements for string transformations, data mutations, and file access. Transformed into static runtime calls.
</p>
<div class="space-y-1 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 bg-white/70 dark:bg-zinc-900/80 p-2.5 rounded border border-indigo-100 dark:border-indigo-900/40 overflow-hidden">
<div><span class="text-zinc-400">Source:</span> CONVERT "," TO "|" IN REC</div>
<div class="text-zinc-400">Target:</div>
<div class="pl-2 leading-snug text-indigo-900 dark:text-indigo-300">
UnibasicRuntime<br/>
&nbsp;&nbsp;.replaceCharacters(...)
</div>
</div>
</div>
<div class="mt-3 pt-2 border-t border-indigo-200 dark:border-indigo-900/50 font-mono text-[11px] text-indigo-700 dark:text-indigo-400 font-semibold">
Mechanism: RuntimeCallCandidates
</div>
</div>
</div>
</div>

### 1. Built-in Functions: `RuntimeCallMappings`

UniBasic programs rely heavily on standard built-in functions such as `DCOUNT`, `FIELD`, `COUNT`, and `SPACE`. In the source AST, the parser represents these directly as `Expression.FunctionCall(name, arguments)`.

Because Java has no native equivalent for behaviors like `DCOUNT` (which counts delimited substrings separated by markers or characters), the transpiler maps each built-in function to a dedicated runtime method using an enum lookup table: `RuntimeCallMappings`:

```java
// Note: Simplified version for illustration
public final class RuntimeCallMappings {

    private static final Map<StandardLibraryFunction, RuntimeTarget> MAPPINGS;

    static {
        Map<StandardLibraryFunction, RuntimeTarget> map = new EnumMap<>(StandardLibraryFunction.class);

        map.put(DCOUNT,  new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "countDelimitedValues", JavaType.UNIBASIC_VALUE));
        map.put(SPACE,   new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "addSpace",             JavaType.UNIBASIC_VALUE));
        map.put(TRIM,    new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "trimAll",              JavaType.UNIBASIC_VALUE));
        map.put(TRIMB,   new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "backwardTrim",         JavaType.UNIBASIC_VALUE));
        map.put(TRIMF,   new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "forwardTrim",          JavaType.UNIBASIC_VALUE));

        MAPPINGS = Collections.unmodifiableMap(map);
    }

    public static RuntimeTarget lookup(StandardLibraryFunction function) {
        return Optional.ofNullable(MAPPINGS.get(function))
                .orElseThrow(() -> new IllegalArgumentException("Unknown UniBasic function: " + function));
    }
}
```

Whenever a program calls `TOTAL = DCOUNT(RECORD, DELIM)`, the transpiler looks up `DCOUNT` via `RuntimeCallMappings.lookup(DCOUNT)` and produces a direct call to `UnibasicRuntime.countDelimitedValues(record, delim)`.

### 2. Operations on `UnibasicValue`: Dynamic Instance Methods

Because plain UniBasic variables bind to `UnibasicValue`, source operators cannot become native Java operators:
* **Java Has No Operator Overloading:** Java does not allow `+`, `-`, or `*` on custom classes. An expression like `val1 + val2` where both operands are `UnibasicValue` will not compile.
* **Dynamic Coercion Rules:** UniBasic operators coerce values at runtime. Consider:

```basic
RESULT = "100" + 5
```

In UniBasic, `+` is always arithmetic addition, turning `"100"` into a number to produce `105`.

Because Java has no operator overloading and does not follow UniBasic's coercion rules, arithmetic, comparisons, and string concatenation become **instance method calls on `UnibasicValue`**.

Rather than letting transformers build method calls with ad-hoc strings, the transpiler routes all `UnibasicValue` method calls through `UnibasicValueCalls`:

```java
// Note: Code trimmed for brevity
public final class UnibasicValueCalls {

    public static Expression.InstanceCall add(Expression target, Expression argument) {
        return arithmetic(target, "add", argument);
    }

    public static Expression.InstanceCall subtract(Expression target, Expression argument) {
        return arithmetic(target, "subtract", argument);
    }

    private static Expression.InstanceCall arithmetic(Expression target, String methodName, Expression argument) {
        return Expression.InstanceCall.onObject(target, methodName, List.of(argument), JavaType.UNIBASIC_VALUE);
    }

    // Additional methods (multiply, divide, concat, comparisons, isTruthy) trimmed for brevity
}
```

Once transformed, the code emitter renders:

```java
result = UnibasicValue.from("100").add(UnibasicValue.from(5));
```

### 3. Language Statements: Transforming First-Class Keywords

UniBasic has built-in statements for operations that Java handles through libraries:
* **String and Delimiter Transformations:** Statements like `CONVERT "," TO "|" IN CUSTOMER.RECORD` modify string characters and delimited values directly.
* **Database and File Operations:** Statements like `OPEN "CUSTOMERS" TO F.CUSTOMERS ELSE ...` open file tables and bind handles conditionally.
* **Dynamic Array Mutations:** Statements like `INS`, `DEL`, and `LOCATE` edit multi-value strings in place.

Java has no built-in keywords for character conversion or file handle binding. The parser builds dedicated statement AST nodes (`Statement.Convert`, `Statement.Open`), and their transformers convert them into static runtime calls:

```java
// Emitted Java Target for CONVERT:
customerRecord = UnibasicRuntime.replaceCharacters(customerRecord, UnibasicValue.from(","), UnibasicValue.from("|"));

// Emitted Java Target for OPEN:
fCustomers = UnibasicFileRuntime.openFile(UnibasicValue.from("CUSTOMERS"));
```

---

## How Runtime Code is Produced Across the Pipeline

Runtime calls do not appear out of nowhere. They are built step by step as source text is checked, enriched, and transformed across the pipeline.

Here is how source code moves through the transpiler stages into target runtime calls:

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
The Transformation Pipeline: From Source Code to Runtime Calls
</div>
<div class="p-5 sm:p-6 space-y-4">
<div class="grid grid-cols-1 md:grid-cols-4 gap-3">
<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-sky-600 dark:text-sky-400 uppercase tracking-wider mb-1">Stage 1</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Parser</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
Consumes tokens and emits a pure <strong>Source AST</strong> representing syntax. Contains zero Java knowledge.
</p>
</div>
<div class="mt-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-500">
Output: Source AST
</div>
</div>

<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider mb-1">Stage 2</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">SEMA</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
Binds symbols, maps shared <code class="font-mono text-zinc-800 dark:text-zinc-200">COMMON</code> blocks to runtime holders, and stamps types.
</p>
</div>
<div class="mt-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-500">
Output: Enriched AST
</div>
</div>

<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider mb-1">Stage 3</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Transformers</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
Transforms source nodes into <strong>Target AST</strong> nodes, synthesizing <code class="font-mono text-zinc-800 dark:text-zinc-200">RuntimeCall</code> expressions where required.
</p>
</div>
<div class="mt-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-500">
Output: Target Java AST
</div>
</div>

<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/60 flex flex-col justify-between">
<div>
<div class="text-[11px] font-mono font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider mb-1">Stage 4</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-1.5">Code Emitter</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
Traverses Target AST and prints clean, formatted, executable Java source files to disk.
</p>
</div>
<div class="mt-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-500">
Output: Executable Java
</div>
</div>
</div>
</div>
</div>

### 1. The Parser: Constructing Pure Source ASTs

The parser consumes tokens and builds a source-level Abstract Syntax Tree. At this stage, the AST contains no knowledge of Java, no knowledge of classes, and no knowledge of runtime methods. 

When the parser encounters a statement like:

```basic
CUSTOMER.NAME = CUSTOMER.REC<1>
```

It emits a pure `Statement.Assignment` holding a `Expression.FieldAccess`:

```java
new Statement.Assignment(
    Identifier.of("CUSTOMER.NAME"),
    new Expression.FieldAccess(
        Identifier.of("CUSTOMER.REC"),
        List.of(new Expression.NumberLiteral("1"))
    )
);
```

### 2. SEMA (Semantic Analysis): Enriching the Tree

Before transforming to Java, the Source AST goes through Semantic Analysis (SEMA). SEMA runs cross-program checks and adds facts to the AST that the parser cannot see from syntax alone:

* **Variable Scope and Symbol Resolution:** SEMA determines whether an identifier is a local variable, a subroutine parameter, or a shared memory cell.
* **COMMON Block Resolution:** UniBasic programs share state across subroutines using `COMMON` blocks (for example, `COMMON /GNM/ GNM.MESSAGE` or an unnamed `COMMON BATCH.NAME, CRP.AXN`). Because separate files share a `COMMON` block **by slot position** rather than by variable name, SEMA resolves each declaration's slot index and rewrites reads and writes into runtime calls. Here is a minimal example directly from our integration tests (`CommonIntegrationTest`):

```basic
* Calling program: ADV.SCREEN
COMMON BATCH.NAME, CRP.AXN
CRP.AXN = 'G'
CALL TPS.LOOKUP

* Target subroutine: TPS.LOOKUP (different variable name at slot 2!)
SUBROUTINE TPS.LOOKUP
COMMON BATCH.NAME, CRP.ACTION
PRINT CRP.ACTION
RETURN
```

Even though `ADV.SCREEN` calls the second slot `CRP.AXN` and `TPS.LOOKUP` calls it `CRP.ACTION`, both transpile to slot `2` in `UnibasicRuntime`:

```java
// AdvScreen.java (writes slot 2 of unnamed COMMON)
UnibasicRuntime.setCommon(UnibasicValue.from("CRP.AXN"), UnibasicValue.from(2), UnibasicValue.from("G"));
TpsLookup.newInstance().tpsLookup();

// TpsLookup.java (reads slot 2 of unnamed COMMON)
UnibasicTerminalRuntime.println(UnibasicRuntime.getCommon(UnibasicValue.from("CRP.ACTION"), UnibasicValue.from(2)));
```

Named blocks (such as `COMMON /GNM/ GNM.MESSAGE`) follow the exact same positional mechanism through `UnibasicSessionRuntime.setCommon(UnibasicValue.from("GNM"), UnibasicValue.from("GNM.MESSAGE"), UnibasicValue.from(1), ...)`.

* **Reference Cell Inference:** SEMA checks subroutine signatures across the codebase to find which arguments are modified inside subroutines, marking those variables to use `Var<T>` reference cell wrappers.

### 3. Transformers: Transforming into Target AST with Runtime Calls

Once SEMA finishes, the **Transformers** convert UniBasic Source AST nodes into Java Target AST nodes.

Whenever a UniBasic construct has no direct Java equivalent, the transformer creates a `com.unibasictojava.transpiler.target.ast.Expression.RuntimeCall`.

---

## Transforming Statements to the Target AST

Let's look at a concrete example: character conversion with `CONVERT`:

```basic
CONVERT "," TO "|" IN CUSTOMER.RECORD
```

In UniBasic, `CONVERT` replaces characters in a variable in place. The parser produces a source AST node:

```java
// Source AST produced by the parser:
new Statement.Convert(
    new Expression.StringLiteral(","),
    new Expression.StringLiteral("|"),
    Expression.Identifier.of("CUSTOMER.RECORD")
);
```

To translate this into Java, the transpiler turns the source statement into a Java assignment that saves the runtime call's return value. The Java output we want is:

```java
customerRecord = UnibasicRuntime.replaceCharacters(customerRecord, UnibasicValue.from(","), UnibasicValue.from("|"));
```

<div class="not-prose my-6 rounded-xl border border-indigo-200/80 bg-indigo-50/40 p-5 font-sans space-y-2.5">
  <div class="text-sm font-bold text-zinc-900">What Does AST Transformation Cover?</div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">Converting a Source AST into a Target AST spans several distinct responsibilities beyond syntax translation:</p>
  <ul class="list-disc pl-5 text-[14.5px] text-zinc-700 space-y-1.5 m-0">
    <li><strong>Mapping Language Statements to Runtime Calls:</strong> Translating statements without a direct Java equivalent (such as <code>CONVERT</code>) into target assignments capturing runtime calls.</li>
    <li><strong>Adopting Target Naming Conventions:</strong> Rewriting uppercase dot-separated identifiers like <code>FIRST.NAME</code> into idiomatic Java camelCase (<code>firstName</code>).</li>
    <li><strong>Reconciling Indexing Models:</strong> Shifting 1-based UniBasic array indices into 0-based Java array indices inside <code>ArrayAccess</code> expressions.</li>
  </ul>
</div>

In the Target AST, this transformed statement is represented as a `Statement.Assignment` wrapping an `Expression.RuntimeCall`:

```java
// Target AST structure representing the transformed statement for Convert:
new Statement.Assignment(
    Expression.Identifier.of("customerRecord"),
    new Expression.RuntimeCall(
        "UnibasicRuntime",
        "replaceCharacters",
        List.of(
            Expression.Identifier.of("customerRecord"),
            new Expression.StringLiteral(",").wrapIn(RuntimeClass.UNIBASIC_VALUE),
            new Expression.StringLiteral("|").wrapIn(RuntimeClass.UNIBASIC_VALUE)
        ),
        JavaType.UNIBASIC_VALUE
    )
);
```

While this is the target representation the code emitter needs to generate Java source code, **transformers do not construct this target node by hardcoding class names and method strings directly**.

---

## Why Candidate Abstractions?

Built-in functions like `DCOUNT` and `COUNT` map cleanly through `RuntimeCallMappings` because they are simple function-to-function translations.

However, when building statement and operator transformers like `ConvertTransformer`, we face a design choice:

### Option 1: Hardcoding Runtime Calls Inside Transformers

The most direct approach is for each transformer to create `Expression.RuntimeCall` itself using hardcoded class and method names:

```java
// Option 1: ConvertTransformer directly hardcodes the runtime call
public Statement transform(Statement statement) {
    Convert convertStatement = (Convert) statement;
    
    Expression assignmentTarget = Expression.Identifier.of(convertStatement.variable().name());
    
    // The transformer manually hardcodes the runtime target:
    Expression convertCall = new Expression.RuntimeCall(
        "com.unibasictojava.runtime.UnibasicRuntime",
        "replaceCharacters",
        adapt(convertStatement.variable(), convertStatement.search(), convertStatement.replace()),
        JavaType.UNIBASIC_VALUE
    );

    return new Statement.Assignment(assignmentTarget, convertCall);
}
```

At first glance, this looks simple. But in a production transpiler with over 40 statement and operator transformers (for string conversions, field extraction, dynamic insertions, file reads, and matrix reads), this creates two serious problems:

1. **Runtime Call Details Get Scattered Across Transformers:**
   Target class names (`"UnibasicRuntime"`), method names (`"replaceCharacters"`, `"insertIntoDynamicArray"`, `"get"`), argument order, and return types get duplicated across dozens of files. If the structure of a runtime call changes, you have to update every transformer. A transformer should only convert its source AST node, not assemble runtime calls by hand.

2. **We Cannot Generate Runtime Stubs:**
   This is the bigger issue. When runtime calls are hidden as raw strings inside transformer methods, :h[**there is no central catalog that tooling can read**].
   In a large migration, transpiler engineers and runtime engineers work in parallel. How does the runtime team know which classes, methods, parameter types, and overloads to implement?
   With hardcoded strings, they cannot. You cannot scan the codebase to generate `UnibasicRuntime.java` because the required signatures are buried inside transformer methods.
   The runtime team is blocked, forced to read transpiler code by hand or wait for test failures. Contract-first development becomes impossible.

### Option 2: Centralized Candidates (`EligibleForRuntimeCall`)

To solve both problems, we need a **centralized place** where all runtime expectations are declared and maintained.

We divide runtime calls into two centralized structures:
1. **Built-in Functions:** As seen earlier, UniBasic built-in functions (`DCOUNT`, `COUNT`, `SPACE`) are centralized in `RuntimeCallMappings`.
2. **Statements and Complex Operators:** For language statements and operators (such as string conversions, dynamic array mutations, and field accesses), we introduce candidate records implementing the `EligibleForRuntimeCall` marker interface.

```java
// Note: Code trimmed for brevity
public interface EligibleForRuntimeCall {

    RuntimeTarget runtimeTarget();

    List<Expression> arguments();

    // Default methods for stub generation metadata (such as optionalArgumentCount
    // and canTakeAnyObject) are trimmed for brevity.
}
```

Every language construct requiring a runtime call is modeled as an immutable record in `RuntimeCallCandidates`:

```java
public final class RuntimeCallCandidates {

    public record ConvertCandidate(
            Expression variable,
            Expression search,
            Expression replace
    ) implements EligibleForRuntimeCall {

        @Override
        public RuntimeTarget runtimeTarget() {
            return new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "replaceCharacters", JavaType.UNIBASIC_VALUE);
        }

        @Override
        public List<Expression> arguments() {
            return List.of(variable, search, replace);
        }
    }
}
```

Notice what `ConvertCandidate` achieves:
* It encapsulates the target method signature: `replaceCharacters`, returning `UNIBASIC_VALUE`.
* It isolates the required arguments (`variable`, `search`, `replace`) without stringly typed invocation mechanics.
* It lives in a single, discoverable registry alongside all other candidate records.

### How `ConvertTransformer` Uses the Candidate

Now, look at how clean `ConvertTransformer` becomes:

```java
public final class ConvertTransformer extends Transformer {

    private final RuntimeCallFactory runtimeCallFactory;

    public ConvertTransformer(List<TransformerRule> rules) {
        super(rules);
        this.runtimeCallFactory = new RuntimeCallFactory(new ExpressionTransformer());
    }

    @Override
    public Statement transform(com.unibasictojava.transpiler.source.ast.Statement statement) {
        Convert convertStatement = (Convert) statement;

        Identifier rewrittenVariable = (Identifier) this.applyRules(convertStatement.variable());
        com.unibasictojava.transpiler.source.ast.Expression rewrittenSearch = this.applyRules(convertStatement.search());
        com.unibasictojava.transpiler.source.ast.Expression rewrittenReplace = this.applyRules(convertStatement.replace());

        Expression assignmentTarget = Expression.Identifier.of(rewrittenVariable.name());
        Expression convertCall = runtimeCallFactory.resolve( // [!code focus]
                new RuntimeCallCandidates.ConvertCandidate(rewrittenVariable, rewrittenSearch, rewrittenReplace) // [!code focus]
        ); // [!code focus]
        return new Statement.Assignment(assignmentTarget, convertCall);
    }
}
```

The transformer knows nothing about target class names or method strings. It wraps the source arguments in a `ConvertCandidate` and passes it to `RuntimeCallFactory`.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 p-5 font-sans space-y-2.5">
  <div class="text-sm font-bold text-zinc-900">What Is <code>applyRules</code>?</div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">The base <code>Transformer</code> accepts composable <code>TransformerRule</code> instances. Invoking <code>this.applyRules(expression)</code> pipes an expression through each rule in sequence:</p>
  <ul class="list-disc pl-5 text-[14.5px] text-zinc-700 space-y-1.5 m-0">
    <li><strong>Identifier Normalization (<code>VariableNameTransformerRule</code>):</strong> Converts dotted UniBasic names (<code>CUSTOMER.RECORD</code>) into Java camelCase (<code>customerRecord</code>).</li>
    <li><strong>Index Adaptation (<code>ArrayAccessZeroBasedIndicesTransformerRule</code>):</strong> Shifts 1-based UniBasic array indices to 0-based Java indices.</li>
    <li><strong>Convention Parity:</strong> Ensures expressions match target Java conventions before packaging into candidate records for <code>RuntimeCallFactory</code>.</li>
  </ul>
</div>

### The Central Factory: `RuntimeCallFactory`

`RuntimeCallFactory` is the single component in the transpiler that creates Java runtime calls:

```java
public final class RuntimeCallFactory {

    private final ExpressionTransformer transformer;

    public RuntimeCallFactory(ExpressionTransformer transformer) {
        this.transformer = transformer;
    }

    public Expression.RuntimeCall resolve(EligibleForRuntimeCall eligible) {
        RuntimeTarget    target    = eligible.runtimeTarget();
        List<Expression> arguments = new ArrayList<>(eligible.preAdaptedArguments());
        arguments.addAll(adaptArguments(eligible.arguments()));
        return new Expression.RuntimeCall(target.className(), target.methodName(), arguments, target.returnType());
    }

    private List<Expression> adaptArguments(List<com.unibasictojava.transpiler.source.ast.Expression> arguments) {
        return arguments.stream().map(transformer::transform).toList();
    }
}
```

By isolating call construction in `RuntimeCallFactory`:
* Argument transformation is standardized across every transformer.
* Pre-adapted and raw arguments are merged predictably.
* The transformer layer remains 100% decoupled from target runtime mechanics.

---

## Contract-First Development and Automated Stub Generation

Because all runtime calls are now housed in centralized, structured representations (`RuntimeCallCandidates` and `RuntimeCallMappings`), :h[**our transpiler can automatically generate the entire runtime contract**].

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
Contract-First Stub Generation Workflow
</div>
<div class="p-5 sm:p-6 space-y-4">
<div class="grid grid-cols-1 md:grid-cols-3 gap-4">
<div class="rounded-lg border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
<div class="text-[11px] font-mono font-bold text-sky-600 dark:text-sky-400 uppercase tracking-wider mb-1">Centralized Registry</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-2">Candidates &amp; Mappings</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
<code class="font-mono text-zinc-800 dark:text-zinc-200">RuntimeCallCandidates</code> and <code class="font-mono text-zinc-800 dark:text-zinc-200">RuntimeCallMappings</code> declare every runtime method signature, parameter count, and return type inside the transpiler.
</p>
</div>

<div class="rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/40">
<div class="text-[11px] font-mono font-bold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider mb-1">Stub Generator</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-2">RuntimeStubGenerator</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
Inspects records via Java reflection, extracts parameter overloads, and emits compilable Java stub source files (<code class="font-mono text-zinc-800 dark:text-zinc-200">UnibasicRuntime.java</code>, <code class="font-mono text-zinc-800 dark:text-zinc-200">UnibasicValue.java</code>).
</p>
</div>

<div class="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/40">
<div class="text-[11px] font-mono font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider mb-1">Parallel Execution</div>
<div class="text-sm font-bold text-zinc-900 dark:text-zinc-100 mb-2">Zero Drift Parity</div>
<p class="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
<strong>Transpiler Team:</strong> Builds and tests against stubs on day one.<br/>
<strong>Runtime Team:</strong> Implements production methods against the exact generated interface contract.
</p>
</div>
</div>
</div>
</div>

### How Automated Stub Generation Works

We built a dedicated code generation tool inside our repository: `RuntimeStubGenerator`.

Instead of maintaining stubs by hand, the generator uses Java reflection to inspect the candidate and mapping definitions:

1. **Inspecting Candidate Records (`RuntimeCandidatesInspector`):** Scans all inner records implementing `EligibleForRuntimeCall` in `RuntimeCallCandidates.class`, instantiating each candidate with placeholder arguments to read its target signature, argument counts, and optional overload metadata.
2. **Inspecting Built-In Function Mappings (`RuntimeMappingsInspector`):** Iterates through every entry in `RuntimeCallMappings`, extracting method names, parameter arities, and min/max argument ranges.
3. **Merging Method Descriptors:** Combines the inspected methods, deduplicating identical signatures across candidates and generating overloaded methods for optional parameters.
4. **Emitting Stub Classes:** Automatically generates complete Java source files for stub classes (`UnibasicRuntime.java`, `UnibasicValue.java`, `UnibasicGetResult.java`, and others):

```java
// Automatically generated stub emitted by RuntimeStubGenerator:
package com.unibasictojava.runtime;

public final class UnibasicRuntime {

    // Generated from ConvertCandidate:
    public static UnibasicValue replaceCharacters(UnibasicValue arg1, UnibasicValue arg2, UnibasicValue arg3) {
        throw new UnsupportedOperationException();
    }

    // Generated from FieldAccessCandidate:
    public static UnibasicValue get(UnibasicValue arg1, UnibasicValue arg2) {
        throw new UnsupportedOperationException();
    }

    public static UnibasicValue get(UnibasicValue arg1, UnibasicValue arg2, UnibasicValue arg3) {
        throw new UnsupportedOperationException();
    }
}
```

### The Architectural Wins

1. **Zero Developer Blockage:** On day one, the transpiler team ran `./gradlew :tools:generateRuntimeStubs`. The transpiler built and tested generated Java code right away against these stubs, while the runtime team checked out the generated contracts and implemented them against their own tests.
2. **Zero Interface Drift:** Whenever a transpiler engineer added a language feature needing a runtime helper, they added one record to `RuntimeCallCandidates`. Re-running the stub generator updated the runtime contract immediately.
3. **Typed Contract Enforcement:** The boundary between the transpiler and the runtime was never a stale document or verbal agreement. It was a typed code contract generated and checked by the build.

---

## Summary

A transpiler is more than a syntax printer. When migrating legacy apps into a modern language, the runtime library provides the execution layer that preserves original behavior.

By keeping built-in functions in `RuntimeCallMappings`, wrapping statements in `RuntimeCallCandidates`, and building calls through `RuntimeCallFactory`, we achieved:
* **Clean transformers** that focus only on AST structure.
* **A central runtime interface** free of hardcoded strings or fragile signatures.
* **Automated stub generation** that let transpiler and runtime teams work in parallel from day one.

Next in the series: **[Inside a Transpiler (Part 6): Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/)**, where we show how span-based tracing and diagnostics pinpoint recursive-descent parser failures in seconds.
