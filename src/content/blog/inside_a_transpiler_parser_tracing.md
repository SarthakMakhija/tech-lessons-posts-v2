---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 6): Observability in Transpilers: Parser Tracing"
description: "Why standard stack traces fail in recursive descent parsers, and how span-based tracing and sealOnFailure pinpoint Java parser bugs in seconds."
pubDate: 2026-11-26
weight: 6
tags: ["Compiler", "Transpiler", "Parser", "Parsing", "Observability", "Java", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 6): Observability in Transpilers: Parser Tracing"
---

When transpiling over 14,000 legacy files spanning millions of lines of code, parser failures are not edge cases; they are your daily reality.

With proprietary languages like UniBasic, :h[**no formal grammar specification exists**]. There is no official grammar: only vendor manuals and thirty years of code written across different teams. After inlining include files during Source Discovery, single programs often grow past 4,000 lines.

When the parser crashes at line 3,240, a standard Java stack trace is no help. It shows the token where the cursor stopped, but tells you nothing about which parent parser got lost, which delimiter was swallowed, or how the parser got into that state.

Stepping through thousands of tokens in a debugger brings progress to a halt. To move fast, we needed clear diagnostic visibility inside the parser.

In this article, we cover how we added observability to our parser: recording parser runs as nested spans, sealing active spans on failure, and printing trace reports that pinpoint grammar bugs in seconds.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 6 of 7):</strong> After walking through the 7-stage pipeline in <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a>, modular parser registries in <a href="/en/blog/inside_a_transpiler_foundations/" class="underline text-zinc-800 hover:text-black">Part 4: Foundations</a>, and the target runtime layer in <a href="/en/blog/inside_a_transpiler_target_runtime/" class="underline text-zinc-800 hover:text-black">Part 5</a>, this installment shows how span-based parser tracing turns front-end grammar failures into seconds-long diagnosis (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Source Discovery: Inlining Include Files into 4,000-Line Monoliths

In UniBasic systems, code reuse came from include files (`INCLUDE` or `$INCLUDE` statements) that hold global variables, `COMMON` memory blocks, constants, and shared code snippets.

Because UniBasic has no native module system or namespace isolation, a file cannot be parsed on its own until all of its include files are resolved.

Our transpiler handles this upfront during [**Source Discovery**](/en/blog/inside_a_transpiler_architecture/#stage-1-source-discovery), recursively resolving each include directive and pasting the referenced file contents directly into the program source.

<div class="not-prose my-8 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950 font-sans">
<div class="border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs font-semibold text-zinc-600 dark:border-zinc-850 dark:bg-zinc-900 dark:text-zinc-400">
Source Discovery: Include File Inlining
</div>
<div class="p-5 sm:p-6 space-y-4">
<div class="rounded-lg border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
<div class="flex items-center justify-between pb-2 mb-3 border-b border-zinc-200/80 dark:border-zinc-800 text-xs font-bold text-zinc-600 dark:text-zinc-400 font-mono">
<span>PURCHASE.ORDER (Source File)</span>
<span class="rounded bg-zinc-200/70 px-2 py-0.5 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">200 lines</span>
</div>
<div class="space-y-1.5 font-mono text-xs sm:text-sm">
<div class="flex items-center justify-between rounded px-3 py-2 bg-sky-50 text-sky-900 border border-sky-200/70 dark:bg-sky-950/50 dark:text-sky-200 dark:border-sky-900/50">
<span class="font-bold">INCLUDE GLOBAL.DEFS</span>
<span class="text-xs text-sky-700 dark:text-sky-300 font-semibold font-sans">expands to 1,800 lines ↓</span>
</div>
<div class="flex items-center justify-between rounded px-3 py-2 bg-amber-50 text-amber-900 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-900/50">
<span class="font-bold">INCLUDE TAX.RATES.INC</span>
<span class="text-xs text-amber-700 dark:text-amber-300 font-semibold font-sans">expands to 1,500 lines ↓</span>
</div>
<div class="rounded px-3 py-1.5 text-zinc-700 dark:text-zinc-300">
TOTAL = PRICE * TAX
</div>
</div>
</div>
<div class="flex items-center justify-center gap-2 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
<div class="h-px w-12 sm:w-20 bg-zinc-200 dark:bg-zinc-800"></div>
<div class="flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/60 dark:text-indigo-300">
<svg class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3" /></svg>
<span>Source Discovery (Recursive Inlining)</span>
</div>
<div class="h-px w-12 sm:w-20 bg-zinc-200 dark:bg-zinc-800"></div>
</div>
<div class="rounded-lg border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
<div class="flex items-center justify-between pb-2 mb-3 border-b border-zinc-200/80 dark:border-zinc-800 text-xs font-bold text-zinc-600 dark:text-zinc-400 font-mono">
<span>Expanded Program Unit (In-Memory Monolith)</span>
<span class="rounded bg-rose-100 px-2 py-0.5 text-rose-800 font-bold dark:bg-rose-950/60 dark:text-rose-300">3,500 - 4,000+ lines</span>
</div>
<div class="space-y-2 font-mono text-xs sm:text-sm">
<div class="rounded px-3 py-2 bg-sky-50 text-sky-900 border border-sky-200/70 dark:bg-sky-950/50 dark:text-sky-200 dark:border-sky-900/50">
<div class="font-bold text-sky-800 dark:text-sky-300">[ GLOBAL.DEFS contents ]</div>
<div class="text-xs text-sky-600 dark:text-sky-400 font-sans mt-0.5">1,800 lines of shared variables, common memory blocks, and constants</div>
</div>
<div class="rounded px-3 py-2 bg-amber-50 text-amber-900 border border-amber-200/70 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-900/50">
<div class="font-bold text-amber-800 dark:text-amber-300">[ TAX.RATES.INC contents ]</div>
<div class="text-xs text-amber-600 dark:text-amber-400 font-sans mt-0.5">1,500 lines of tax calculations and rule tables</div>
</div>
<div class="rounded px-3 py-1.5 text-zinc-700 dark:text-zinc-300">
TOTAL = PRICE * TAX
</div>
</div>
</div>
</div>
</div>

A 200-line program routinely expands into a **3,000 to 4,000+ line file** before the parser reads its first token.

---

## Why Standard Stack Traces Fail You

When a recursive descent parser fails 3,200 lines into an inlined file, a standard Java exception stack trace is almost useless.

The stack trace shows that `ParseException` was thrown at line 3,240 on token `PRINT`:

```text
com.unibasictojava.transpiler.source.parser.exception.ParseException: 
    Unexpected token 'PRINT' at line 3240
    at StatementParser.parse(StatementParser.java:58)
    at IfParser.parse(IfParser.java:42)
    at ProgramParser.parse(ProgramParser.java:19)
```

The stack trace shows where the cursor stopped, but gives zero clue *why* the parser was there or *which* construct went wrong.

In a recursive descent parser, syntax errors rarely happen at the actual bug. Usually, an earlier parser in the call chain either **over-consumed** or **under-consumed** tokens:

* **Over-Consumption:** A parser consumes too many tokens, swallowing a delimiter, keyword, or trailing token that belonged to an enclosing block.
* **Under-Consumption:** A parser exits too early, leaving extra tokens behind so the next parser starts at the wrong position.

### A Concrete Example: The Missing Loop Terminator

Consider this minimal legacy program:

```basic
1  ORDER.COUNT = 0
2  LOOP
3     ORDER.COUNT = ORDER.COUNT + 1
4  END
5  RETURN
```

In UniBasic, loops begin with `LOOP` and must end with `REPEAT`. The `END` keyword closes conditional blocks (`IF`), `BEGIN CASE` blocks, or subroutines.

On line 4, the developer mistakenly wrote `END` instead of `REPEAT`.

Here is how our parser processes this program using the architecture introduced in [Part 4: Foundations of an Industrial Transpiler](/en/blog/inside_a_transpiler_foundations/#12-composable-statement-dispatch-parsers--transformers):

Recall that `StatementParser` dispatches statements modularly via `StatementParserRegistry`:
* It inspects the token type at the cursor and queries the registry.
* If the token matches a registered statement keyword (such as `LOOP`, `FOR`, or `IF`), the registry invokes that specific statement parser.
* If the token is not a registered keyword, `StatementParser` falls back to `AssignmentParser` (`.orElseGet(this::parseAssignment)`), assuming the statement must be a variable assignment.

Now, trace how this dispatch plays out across the five lines:

<div class="not-prose my-6 overflow-hidden rounded-xl border border-zinc-200 bg-white font-mono text-xs shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
<div class="overflow-x-auto min-w-full">
<div class="min-w-[560px]">
<div class="grid grid-cols-12 border-b border-zinc-200 bg-zinc-50 px-4 py-2.5 font-bold text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
<div class="col-span-1">Line</div>
<div class="col-span-3">Source Code</div>
<div class="col-span-4">Registry Dispatch</div>
<div class="col-span-4">Parser Action &amp; State</div>
</div>
<div class="divide-y divide-zinc-100 text-zinc-700 dark:divide-zinc-850 dark:text-zinc-300">
<div class="grid grid-cols-12 items-center px-4 py-2.5">
<div class="col-span-1 font-bold text-zinc-400">1</div>
<div class="col-span-3 font-semibold text-zinc-900 dark:text-zinc-100">ORDER.COUNT = 0</div>
<div class="col-span-4 text-zinc-500">Registry miss (Identifier)</div>
<div class="col-span-4"><span class="rounded bg-sky-50 px-1.5 py-0.5 text-sky-700 border border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800 font-semibold">AssignmentParser</span> advances to line 2</div>
</div>
<div class="grid grid-cols-12 items-center px-4 py-2.5 bg-indigo-50/30 dark:bg-indigo-950/20">
<div class="col-span-1 font-bold text-indigo-500">2</div>
<div class="col-span-3 font-semibold text-indigo-900 dark:text-indigo-200">LOOP</div>
<div class="col-span-4 text-indigo-600 dark:text-indigo-400 font-semibold">Registry hit (TokenType.Loop)</div>
<div class="col-span-4"><span class="rounded bg-indigo-50 px-1.5 py-0.5 text-indigo-700 border border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800 font-semibold">LoopParser</span> opens compound body</div>
</div>
<div class="grid grid-cols-12 items-center px-4 py-2.5">
<div class="col-span-1 font-bold text-zinc-400">3</div>
<div class="col-span-3 font-semibold text-zinc-900 dark:text-zinc-100">ORDER.COUNT = ...</div>
<div class="col-span-4 text-zinc-500">Registry miss (Identifier)</div>
<div class="col-span-4"><span class="rounded bg-sky-50 px-1.5 py-0.5 text-sky-700 border border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800 font-semibold">AssignmentParser</span> parses inner statement</div>
</div>
<div class="grid grid-cols-12 items-center px-4 py-2.5 bg-amber-50/40 dark:bg-amber-950/20">
<div class="col-span-1 font-bold text-amber-600">4</div>
<div class="col-span-3 font-semibold text-amber-900 dark:text-amber-200">END</div>
<div class="col-span-4 text-amber-700 dark:text-amber-400">Not REPEAT! Fallback kicks in</div>
<div class="col-span-4 flex items-center gap-1.5">
<span class="rounded bg-sky-50 px-1.5 py-0.5 text-sky-700 border border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800 font-semibold">AssignmentParser</span>
<span>Invoked; awaits '='</span>
</div>
</div>
<div class="grid grid-cols-12 items-center px-4 py-2.5 bg-rose-50/40 dark:bg-rose-950/20">
<div class="col-span-1 font-bold text-rose-600">5</div>
<div class="col-span-3 font-semibold text-rose-900 dark:text-rose-200">RETURN</div>
<div class="col-span-4 text-rose-600 dark:text-rose-400">Encountered RETURN; no '=' found</div>
<div class="col-span-4 flex items-center gap-1.5">
<span class="rounded bg-rose-100 px-1.5 py-0.5 text-rose-800 border border-rose-300 dark:bg-rose-900/60 dark:text-rose-200 dark:border-rose-700 font-bold">Crash Site</span>
<span>Fails: missing '=' operator</span>
</div>
</div>
</div>
</div>
</div>
</div>

* **Wrong Turn at Line 4:** Because `END` does not close a loop (`REPEAT` does), `LoopParser` assumed the loop body was still going and passed control back to `StatementParser`. Since `END` is a closing keyword rather than a statement-starting keyword, the registry missed and `StatementParser` fell back to `AssignmentParser`, treating `END` as the variable name in an assignment (`END = ...`).
* **The Failure at Line 5:** `AssignmentParser` expected an `=` operator. Instead, it hit `RETURN` on line 5, failed, and threw a `ParseException` at `RETURN`.

Without tracing, the transpiler reports:

```text
ParseException: Unexpected token 'RETURN' at line 5
```

Looking at line 5 does not help: `RETURN` is valid UniBasic syntax. The stack trace points to line 5, while the real bug was on line 4 (`END` instead of `REPEAT`).

`LoopParser` never closed: it invoked `AssignmentParser` on line 4, which failed at `RETURN` on line 5 because no assignment operator (`=`) followed.

In a 4,000-line inlined file with nested loops and conditionals, finding this bug with a step debugger is slow and frustrating. And during batch runs across 14,000 files, attaching a debugger for every syntax failure is not practical.

### What We Actually Needed to Solve

Before jumping to a design, we wrote down the exact problem we were trying to solve. A Java stack trace only tells you *where* parsing stopped. To pinpoint *where parsing went wrong* in seconds, we needed diagnostics that answer three questions whenever a `ParseException` happens:

1. **What was still open?** Which enclosing statement parsers (`ProgramParser`, `LoopParser`, `IfParser`) were active on the call chain when the crash occurred?
2. **Where did each parser start and stop?** For every statement parser that ran before the failure, which exact line and token did it enter on, and which token did it consume last?
3. **Zero boilerplate inside parsers:** Individual statement parsers (`IfParser`, `LoopParser`, `AssignmentParser`) should not pass logging contexts or write manual trace calls, and capturing this context cannot slow down happy-path parsing across 14,000 files.

---

## How the Idea Originated: From Token Bounds to Observability Spans

To fix this blind spot, we started with a simple fact: :h[**every parser execution begins on a specific token and ends on a specific token**].

We needed a way to record that start token and end token for each parser that ran.

Statements are not flat; they are **nested**. A compound statement like `IF` contains nested statements inside its body:

```basic
1  IF P > Q THEN
2      X = 10
3      Y = 20
4  END
```

In this snippet:
* `IfParser` is the parent span, starting at `[line 1, IF]` and concluding at `[line 4, END]`.
* Nested inside `IfParser` are two child parser executions for the statements in its body:
  * `AssignmentParser` for `X = 10` (starting at `[line 2, X]` and concluding at `[line 3, Y]`).
  * `AssignmentParser` for `Y = 20` (starting at `[line 3, Y]` and concluding at `[line 4, END]`).

This parent-child tree works just like **distributed tracing** (such as OpenTelemetry). When a request travels across services, each unit of work is a **span** with a start time, an end time, and a parent span, and the tree of spans forms a **trace**.

In our parser, the model is the same:
* Span length is measured not in milliseconds, but in **token cursor movement**.
* **Each statement parser call** is a **Span**: it records the parser class, nesting depth, start token, and end token.
* The **ordered list of spans for a program** forms a **Trace**.

Here is how that hierarchical relationship looks visually across nested statement parsers:

<div class="not-prose my-8 overflow-hidden rounded-xl border border-indigo-200/80 bg-white text-xs sm:text-sm shadow-sm dark:border-indigo-900/60 dark:bg-zinc-950 font-sans">
<div class="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/70 px-4 py-2.5 dark:border-indigo-900/50 dark:bg-indigo-950/40">
<div class="flex items-center gap-2">
<span class="rounded bg-indigo-600 px-2 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-white">Trace</span>
<span class="font-semibold text-zinc-900 dark:text-zinc-100">Complete parse record for the program (<code class="font-mono text-xs">ParserTrace</code>)</span>
</div>
<span class="font-mono text-[11px] text-indigo-700 dark:text-indigo-300">3 Spans · Tokens Line 1 → Line 4</span>
</div>
<div class="p-4 sm:p-5 space-y-3">
<div class="grid grid-cols-12 items-end text-[11px] font-mono border-b border-zinc-100 dark:border-zinc-800 pb-2">
<div class="col-span-5 sm:col-span-4 text-zinc-400">Span (depth · parser)</div>
<div class="col-span-7 sm:col-span-8 grid grid-cols-4 gap-1 text-center">
<div class="rounded bg-zinc-100 dark:bg-zinc-900 px-1 py-1"><div class="text-[10px] text-zinc-400">Line 1</div><div class="text-zinc-800 dark:text-zinc-200 font-semibold truncate">IF P &gt; Q THEN</div></div>
<div class="rounded bg-zinc-100 dark:bg-zinc-900 px-1 py-1"><div class="text-[10px] text-zinc-400">Line 2</div><div class="text-zinc-800 dark:text-zinc-200 font-semibold truncate">X = 10</div></div>
<div class="rounded bg-zinc-100 dark:bg-zinc-900 px-1 py-1"><div class="text-[10px] text-zinc-400">Line 3</div><div class="text-zinc-800 dark:text-zinc-200 font-semibold truncate">Y = 20</div></div>
<div class="rounded bg-zinc-100 dark:bg-zinc-900 px-1 py-1"><div class="text-[10px] text-zinc-400">Line 4</div><div class="text-zinc-800 dark:text-zinc-200 font-semibold truncate">END</div></div>
</div>
</div>
<div class="grid grid-cols-12 items-center gap-2 rounded-lg border border-purple-200/80 bg-purple-50/40 p-2.5 dark:border-purple-900/50 dark:bg-purple-950/20">
<div class="col-span-5 sm:col-span-4 flex flex-wrap items-center gap-1.5 font-mono text-xs">
<span class="rounded bg-purple-600 px-1.5 py-0.5 text-[10px] font-bold text-white">Span #0</span>
<span class="font-semibold text-purple-900 dark:text-purple-200">IfParser</span>
<span class="text-[11px] text-zinc-500">depth 0</span>
</div>
<div class="col-span-7 sm:col-span-8">
<div class="rounded-md bg-purple-100 dark:bg-purple-900/60 border border-purple-300/80 dark:border-purple-700 px-2.5 py-1 font-mono text-[11px] text-purple-900 dark:text-purple-100 flex items-center justify-between">
<span>[line 1, IF]</span>
<span>→</span>
<span>[line 4, END]</span>
</div>
</div>
</div>
<div class="grid grid-cols-12 items-center gap-2 rounded-lg border border-sky-200/80 bg-sky-50/40 p-2.5 dark:border-sky-900/50 dark:bg-sky-950/20">
<div class="col-span-5 sm:col-span-4 flex flex-wrap items-center gap-1.5 pl-3 font-mono text-xs">
<span class="text-zinc-400 select-none">└─</span>
<span class="rounded bg-sky-600 px-1.5 py-0.5 text-[10px] font-bold text-white">Span #1</span>
<span class="font-semibold text-sky-900 dark:text-sky-200">AssignmentParser</span>
<span class="text-[11px] text-zinc-500">depth 1</span>
</div>
<div class="col-span-7 sm:col-span-8 grid grid-cols-4">
<div class="col-start-2 col-span-2 rounded-md bg-sky-100 dark:bg-sky-900/60 border border-sky-300/80 dark:border-sky-700 px-2 py-1 font-mono text-[11px] text-sky-900 dark:text-sky-100 text-center truncate">
[line 2, X] → [line 3, Y]
</div>
</div>
</div>
<div class="grid grid-cols-12 items-center gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/40 p-2.5 dark:border-emerald-900/50 dark:bg-emerald-950/20">
<div class="col-span-5 sm:col-span-4 flex flex-wrap items-center gap-1.5 pl-3 font-mono text-xs">
<span class="text-zinc-400 select-none">└─</span>
<span class="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white">Span #2</span>
<span class="font-semibold text-emerald-900 dark:text-emerald-200">AssignmentParser</span>
<span class="text-[11px] text-zinc-500">depth 1</span>
</div>
<div class="col-span-7 sm:col-span-8 grid grid-cols-4">
<div class="col-start-3 col-span-2 rounded-md bg-emerald-100 dark:bg-emerald-900/60 border border-emerald-300/80 dark:border-emerald-700 px-2 py-1 font-mono text-[11px] text-emerald-900 dark:text-emerald-100 text-center truncate">
[line 3, Y] → [line 4, END]
</div>
</div>
</div>
</div>
<div class="border-t border-zinc-200 bg-zinc-50/80 px-4 py-3 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-400 grid grid-cols-1 sm:grid-cols-2 gap-2">
<div><strong class="text-zinc-900 dark:text-zinc-100">Single Span:</strong> One parser call (<code class="font-mono text-[11px]">Span #0</code>, <code class="font-mono text-[11px]">#1</code>, or <code class="font-mono text-[11px]">#2</code>) with its depth and token range.</div>
<div><strong class="text-zinc-900 dark:text-zinc-100">Full Trace:</strong> This entire outer container holding all spans captured for the file in order.</div>
</div>
</div>

---

## The Mechanics: `openSpan`, `closeSpan`, and `sealOnFailure`

The contract for parser tracing is captured by the `ParserTrace` interface:

```java
public interface ParserTrace {
    void openSpan(Class<?> parserClass, Token startToken);
    void closeSpan(Token endToken);
    void sealOnFailure(Token failureToken);
    ParserTraceEntries entries();
}
```

The underlying implementation, `CollectingParserTrace`, maintains an active stack of in-flight spans:

```java
public final class CollectingParserTrace implements ParserTrace {
    private final Deque<ParserSpan> openSpans    = new ArrayDeque<>();
    private final List<ParserTraceEntry> entries = new ArrayList<>();
    private int currentDepth                     = 0;
    private int spanId                           = 0;
    private boolean sealed                       = false;

    @Override
    public void openSpan(Class<?> parserClass, Token startToken) {
        openSpans.push(new ParserSpan(parserClass, startToken, currentDepth, spanId));
        spanId++;
        currentDepth++;
    }

    @Override
    public void closeSpan(Token endToken) {
        currentDepth--;
        ParserSpan span = openSpans.pop();
        span.closeWith(endToken);
        entries.add(new ParserTraceEntry(span));
    }
}
```

Each span follows a simple lifecycle:

1. **`openSpan`:** When a statement parser begins, `openSpan` pushes a new `ParserSpan` onto `openSpans` and increments `currentDepth`.
2. **`closeSpan`:** When the parser succeeds, `closeSpan` pops the span, decrements `currentDepth`, records the current token as `endToken`, and adds the entry to the trace list.

### The Problem of In-Flight Spans on Failure

What happens when an unexpected token throws a `ParseException` deep inside nested blocks?

In Java, an exception unwinds the call stack right away. If four statement parsers were open (`SubroutineParser` → `LoopParser` → `IfParser` → `AssignmentParser`), none of their `closeSpan` calls execute, and their trace context would be lost.

To prevent this, `ParserTrace` introduces :h[**`sealOnFailure`**]:

```java
@Override
public void sealOnFailure(Token failureToken) {
    if (sealed) {
        return;
    }
    sealed = true;
    while (!openSpans.isEmpty()) {
        ParserSpan span = openSpans.pop();
        span.closeWith(failureToken); // [!code focus]
        entries.add(new ParserTraceEntry(span)); // [!code focus]
    }
}
```

When a `ParseException` occurs, `sealOnFailure` pops every in-flight span from the active stack, marks each one as closed at the exact token where the cursor failed, and adds them all to the completed trace.

The entire trace is then attached directly to the `ParseException` object, ensuring zero diagnostic information is lost.

---

## Why `StatementParserRegistry` Makes This Clean

Tracing cuts across every parser. If each statement parser had to open and close spans by hand, the parser code would fill up with repetitive boilerplate:

```java
// ANTIPATTERN: Polluting parsers with cross-cutting tracing concerns
public class IfParser {
    public Statement parse() {
        trace.openSpan(IfParser.class, cursor.peek());
        try {
            // ... parsing logic ...
            trace.closeSpan(cursor.peek());
            return result;
        } catch (ParseException exception) {
            trace.sealOnFailure(cursor.peek());
            throw exception;
        }
    }
}
```

Repeating that across all statement parsers would clutter grammar rules, risk missed `closeSpan` calls, and tie every parser class to the tracing subsystem.

Instead, we built tracing right into the **modular statement registry** introduced in [Pillar 1](/en/blog/inside_a_transpiler_foundations/#12-composable-statement-dispatch-parsers--transformers).

In `StatementParserRegistry`, all statement parsers are registered in a single central map:

```java
public final class StatementParserRegistry {
    private final Map<TokenType, Entry> parsers = new HashMap<>(); // [!code focus]
    private final TokenCursor cursor;
    private final ParserTrace parserTrace;
    
    // ...
}
```

Because `StatementParserRegistry` owns the construction and dispatch of every statement parser, :h[**it wraps each parser transparently with tracing outside the parser classes themselves**]:

```java
parsers.put(TokenType.If,   Entry.of(traced(IfParser.class,   new IfParser(cursor, statementParser)::parse))); // [!code focus]
parsers.put(TokenType.For,  Entry.of(traced(ForParser.class,  new ForParser(cursor, statementParser)::parse))); // [!code focus]
parsers.put(TokenType.Loop, Entry.of(traced(LoopParser.class, new LoopParser(cursor, statementParser)::parse))); // [!code focus]
```

The `traced` helper encapsulates the complete span lifecycle in one central method:

```java
Supplier<Statement> traced(Class<?> parserClass, Supplier<Statement> parser) {
    return () -> this.runWithTrace(parserClass, parser);
}

private Statement runWithTrace(Class<?> parserClass, Supplier<Statement> parser) {
    parserTrace.openSpan(parserClass, cursor.peek().orElseGet(Token::endOfSource)); // [!code focus]
    try {
        Statement result = parser.get();
        parserTrace.closeSpan(cursor.peek().orElseGet(Token::endOfSource)); // [!code focus]
        return result;
    } catch (ParseException exception) {
        parserTrace.sealOnFailure(cursor.peek().orElseGet(Token::endOfSource)); // [!code focus]
        exception.attachTrace(parserTrace);
        throw exception;
    }
}
```

### Why This Design Works Well

1. **Zero Tracing Code in Parsers:** Statement parsers (`IfParser`, `ForParser`, `LoopParser`) stay 100% pure. They read from a cursor, apply grammar rules, and return an AST node without knowing anything about `ParserTrace`, `ParserSpan`, or telemetry.
2. **Automatic Tracing for New Parsers:** To add a new statement parser, you write the parser class and register it in `StatementParserRegistry`. Tracing comes along automatically with zero extra code.
3. **Zero-Allocation Production Mode:** In production, swapping in `NoOperationParserTrace` (where `openSpan` and `closeSpan` are no-ops) removes tracing overhead completely without allocating span objects. During development or when running the CLI with `--trace`, `CollectingParserTrace` is plugged in.

---

## Diagnosing Failures: Reading Traces Bottom-Up

When a parse fails, the transpiler command-line interface formats the attached `ParserTrace` into an indented diagnostic report.

Let's return to our earlier example:

```basic
1  ORDER.COUNT = 0
2  LOOP
3     ORDER.COUNT = ORDER.COUNT + 1
4  END
5  RETURN
```

When executed with `--trace`, the CLI outputs the following trace report:

```text
PARSE TRACE  COUNT.ORDERS
────────────────────────────────────────────────────────────
AssignmentParser                     ORDER.COUNT → LOOP  (line 1 → 2)
LoopParser                           LOOP →   (line 2 → 5)
  AssignmentParser                     ORDER.COUNT → END  (line 3 → 4)
  AssignmentParser                     END →   (line 4 → 5)
```

Instead of stepping through tokens in a debugger, :h[**an engineer diagnoses the root cause in seconds by reading the trace bottom-up**]:

1. **Look at the bottom-most entry:** The innermost parser executing at the moment of failure was `AssignmentParser`, starting at `END` on line 4 and halting at line 5. 
2. **Ask why it ran:** Why was `AssignmentParser` executing on line 4? Because `StatementParser` fell back to its default assignment rule.
3. **Look at the enclosing parent span:** Directly above it is `LoopParser`, which opened on line 2 (`LOOP`) and stayed active all the way to line 5 (`LOOP → (line 2 → 5)`).
4. **The root cause is immediately obvious:** `LoopParser` opened on line 2 and never found `REPEAT`. It took line 4's `END` as an assignment, and the parse failed on line 5.

By inspecting the starting and concluding tokens of the bottom-most spans, you instantly spot where the parser crossed an unexpected boundary without ever guessing or inspecting stack traces.

---

## Summary

When modernizing thousands of undocumented legacy files, treating the parser as a black box stalls progress.

By modeling parser runs as spans and keeping tracing inside `StatementParserRegistry`, we turned parser debugging from guesswork into a quick, repeatable check.

Next in the series: **[Inside a Transpiler (Part 7): Transpiling at Enterprise Scale](/en/blog/inside_a_transpiler_enterprise_scale/)**, covering real-world issues across 14,000+ programs, how we solved them, and lessons from enterprise modernization.
