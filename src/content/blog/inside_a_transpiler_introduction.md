---
author: "Sarthak Makhija"
title: "Inside a Transpiler: Introduction"
description: "Legacy modernization of 14,000+ UniBasic files into structured Java 17 without an official grammar, and the 7-part roadmap for this series."
pubDate: "2026-11-22"
weight: 0
tags: ["Compiler", "Transpiler", "Java", "UniBasic", "Legacy code", "Legacy Modernization"]
draft: false
caption: "Inside a Transpiler: Introduction"
---

Large enterprise systems often hit the same bottleneck: millions of lines of critical business logic locked inside older languages. Rewriting all of that code by hand is slow, expensive, and error-prone.

We recently migrated an enterprise system of over **14,000 files** written in **[UniBasic](https://www.unibasic.com/)** over to **Java 17**. Rather than rewriting those programs by hand or relying on fragile text-replacement scripts, we built a deterministic **transpiler** from scratch.

A **transpiler** (a source-to-source compiler) parses source code in one programming language and translates it into valid, readable source code in another language with the same runtime behavior. Unlike a regular compiler that emits machine code or bytecode, our transpiler reads legacy UniBasic and outputs Java 17 source files that teams can build, debug, and maintain.

## What is UniBasic?

UniBasic is a procedural, dynamically typed programming language used primarily with database systems like Rocket UniData and UniVerse. Built for data-heavy business applications, it works very differently from modern object-oriented or statically typed languages:

* **Dynamic Typing & String-Number Duality:** Variables have no static type declarations. A variable holding `"42"` can take part in math, string concatenation, or boolean checks without explicit conversion.
* **Dynamic Multi-Value Arrays:** Instead of classes or tables, UniBasic packs nested records into plain strings separated by delimiter characters such as Attribute Marks (`@AM`) and Value Marks (`@VM`).
* **Pass-by-Reference by Default:** Variable arguments passed to a subroutine (`CALL`) are passed by reference. Changes made inside the subroutine immediately update the calling program's variables.
* **Global Shared State via COMMON:** Subroutines share state across separate files through named or unnamed `COMMON` memory blocks, acting like shared global variables.
* **Unstructured Control Flow:** Code relies heavily on `GOTO`, `GOSUB`, and labels. Labels can sit anywhere, even inside an `IF` block or loop, and code can jump directly into a conditional branch from outside.

To see these characteristics in action, consider a typical snippet:

```basic
TOTAL = "0"                             ;* (1)
RECORD<1, 2> = "ITEM-42"                ;* (2)
IF RECORD<1, 2> # "" THEN
    CALL PROCESS.ITEM(TOTAL, RECORD)    ;* (3)
    GOSUB PRINT.TOTAL                   ;* (4)
END
STOP

PRINT.TOTAL:                            ;* (5)
    TOTAL = TOTAL + 10                  ;* (6)
    PRINT "TOTAL: " : TOTAL
RETURN
```

1. **Dynamic typing:** Variables require no declaration or type annotations. `TOTAL` starts life as a string `"0"`.
2. **Dynamic multi-value arrays:** `RECORD` is stored as a single flat string where attributes are separated by `@AM` and nested entries within an attribute are separated by `@VM`. `RECORD<1, 2> = "ITEM-42"` writes to the 2nd entry inside the 1st attribute, inserting missing delimiters if needed.
3. **Pass-by-reference by default:** `CALL` invokes an external subroutine; both `TOTAL` and `RECORD` are passed by reference and can be updated inside `PROCESS.ITEM`.
4. **Shared local state:** `GOSUB` jumps to a local label. It does not create a new stack frame: the main routine and the target label share the exact same variable scope.
5. **Labels as jump targets:** `PRINT.TOTAL:` is not a function with its own scope; it is simply a line marker in the program.
6. **String-number conversion:** The string `"0"` is automatically treated as a number when adding `10`.

<div class="not-prose my-6 rounded-xl border border-sky-200 bg-sky-50/50 p-5 font-sans">
  <div class="text-xs font-mono font-bold uppercase tracking-wider text-sky-700 mb-1.5">Syntax Note: Dynamic Attributes (&lt;...&gt;) vs. Arrays ((...))</div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">
    In UniBasic, angle brackets (<code class="font-mono text-xs bg-white px-1 py-0.5 rounded border border-sky-200">RECORD&lt;1, 2&gt;</code>) index into a delimiter-separated string, whereas parentheses (<code class="font-mono text-xs bg-white px-1 py-0.5 rounded border border-sky-200">DIM SCORES(10)</code> and <code class="font-mono text-xs bg-white px-1 py-0.5 rounded border border-sky-200">SCORES(1)</code>) declare and index a fixed-size 1-based array, using the same syntax as a function call.
  </p>
</div>

Because Java checks types at compile time, the transpiler has to connect UniBasic's untyped variables to Java's strict type rules. Our target runtime provides a wrapper type (`UnibasicValue`) for variables that switch between strings and numbers, while constructs such as dimensioned arrays and command results need exact static types. To make method signatures match across files, the transpiler builds per-program symbol tables and propagates types across `CALL` boundaries until every variable's type settles.

### What Does the Generated Java Look Like?

Before diving into the architecture, look at one small end-to-end example from our integration tests (`COUNT.UP`):

```basic
COUNTER = 0
GOSUB INCREMENT
PRINT COUNTER

INCREMENT:
    COUNTER = COUNTER + 1
RETURN
```

The transpiler produces the following Java class:

```java
package com.generated;

import com.unibasic.runtime.*;

public class CountUp {
    private UnibasicValue counter = UnibasicValue.from("");

    public static CountUp newInstance() {
        return new CountUp();
    }

    public void countUp() {
        this.counter = UnibasicValue.from(0);
        this.increment();
        UnibasicTerminalRuntime.println(this.counter);
        this.increment(); // UniBasic falls through into INCREMENT at the end
    }

    private void increment() {
        this.counter = this.counter.add(UnibasicValue.from(1));
    }
}
```

Even in seven lines of UniBasic, you can already see several core steps at work: `counter` becomes an instance field because the main routine and `INCREMENT` share it, `INCREMENT:` becomes a private method (`increment()`), fall-through execution at the end of the main code stays intact, and dynamic math turns into `UnibasicValue` calls.

## The Mission: Transpiling 14,000+ Files

This was not a toy demo. We had to migrate **more than 14,000 legacy source files** into clean, compilable Java, guided by three clear goals:

<div class="grid grid-cols-1 md:grid-cols-3 gap-4 my-6 font-sans">
  <div class="p-5 bg-gradient-to-br from-emerald-50/50 via-white to-white border border-emerald-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-emerald-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-600">Criterion 1</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Clean Compilation</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">Emitted Java code must compile cleanly with standard Java toolchains (<code>javac</code>) without warnings or suppressed errors.</p>
    </div>
  </div>

  <div class="p-5 bg-gradient-to-br from-emerald-50/50 via-white to-white border border-emerald-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-emerald-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 6l3 1m0 0l-3 9a5.002 5.002 0 006.001 0M6 7l3 9M6 7l6-2m6 2l3-1m-3 1l-3 9a5.002 5.002 0 006.001 0M18 7l3 9m-3-9l-6-2m0-2v2m0 16V5m0 16H9m3 0h3"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-600">Criterion 2</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Behavioral Parity</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">Transpiled code must preserve the exact runtime behavior, variable changes, and control flow of the original UniBasic programs.</p>
    </div>
  </div>

  <div class="p-5 bg-gradient-to-br from-emerald-50/50 via-white to-white border border-emerald-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-emerald-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-2.5 mb-2.5">
        <div class="w-8 h-8 rounded-lg bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4"></path></svg>
        </div>
        <div>
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-600">Criterion 3</div>
          <div class="font-bold text-[15px] text-zinc-900 leading-snug">Structured Constructs</div>
        </div>
      </div>
      <p style="margin: 0;" class="text-[13.5px] text-zinc-600 leading-relaxed">Generated code must produce readable Java classes, methods, and loops that developers can inspect, debug, and maintain instead of flattened dispatch loops.</p>
    </div>
  </div>
</div>

Building our own deterministic transpiler let us design for all three goals from day one.

## Reverse-Engineering a Grammar Without a Specification

In textbook compiler work, you start with a clean, formal EBNF grammar. We did not have one.

UniBasic has no public formal grammar specification. To build our parsers, we scanned the client's 14,000-file codebase to collect the statement forms and syntax variations that actually appeared in their code.

For example, `MATREAD` appears with different combinations of optional clauses (`FROM`, `THEN`, `ELSE`, `LOCKED`, `ON ERROR`). Scanning their files showed how statements were actually used in this codebase, letting us build parsers for real production code without guessing or trying to cover unused corners of the language. Their codebase became our working spec.

<div class="my-8 p-6 bg-gradient-to-br from-purple-50/60 via-white to-white border border-purple-200/80 rounded-2xl font-sans shadow-xs">
  <div class="flex items-center gap-3 mb-4">
    <div class="w-9 h-9 rounded-xl bg-purple-100/80 border border-purple-200/60 flex items-center justify-center shrink-0">
      <svg class="w-5 h-5 text-purple-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z"></path></svg>
    </div>
    <div>
      <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-purple-600">Commentary</div>
      <div class="text-[18px] font-bold font-sans text-zinc-900 leading-snug">On the Use of AI</div>
    </div>
  </div>

  <p class="text-zinc-700 text-[15px] leading-relaxed mb-4">
    Building a transpiler from scratch without an official grammar is a huge undertaking. Throughout the project, we worked with AI (specifically Claude) across five practical areas:
  </p>

  <div class="space-y-3 my-4">
    <div class="flex items-start gap-2.5">
      <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">1</span>
      <div class="text-[14.5px] text-zinc-700 leading-relaxed"><strong class="text-zinc-900">Identifying Usage Patterns:</strong> Claude helped spot real usage patterns of complex statements like <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">MATREAD</code> and <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">GOTO</code> across the client's 14,000-file codebase.</div>
    </div>
    <div class="flex items-start gap-2.5">
      <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">2</span>
      <div class="text-[14.5px] text-zinc-700 leading-relaxed"><strong class="text-zinc-900">Writing Parsers on Established Foundations:</strong> Once we built the parser base helpers (<code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">expectIdentifier</code>, <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">expectKeyword</code>, and <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">expect*</code>), Claude helped write individual statement parsers on top of them.</div>
    </div>
    <div class="flex items-start gap-2.5">
      <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">3</span>
      <div class="text-[14.5px] text-zinc-700 leading-relaxed"><strong class="text-zinc-900">Debugging Parser Gaps:</strong> When programs failed to parse, Claude helped inspect failing lines and catch syntax errors until we built our own <a href="/en/blog/inside_a_transpiler_parser_tracing/" class="text-purple-700 underline font-medium hover:text-purple-900">Parser Tracing</a>.</div>
    </div>
    <div class="flex items-start gap-2.5">
      <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">4</span>
      <div class="text-[14.5px] text-zinc-700 leading-relaxed"><strong class="text-zinc-900">Explaining Legacy Constructs for Transformers:</strong> It clarified how older statements like <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">OCONV</code>, <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">MATREAD</code>, and dynamic arrays behave at runtime while we wrote the <strong>transformers</strong> (the layer that converts the Source AST to the Java Target AST).</div>
    </div>
    <div class="flex items-start gap-2.5">
      <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">5</span>
      <div class="text-[14.5px] text-zinc-700 leading-relaxed"><strong class="text-zinc-900">Spotting Silent Logical Bugs:</strong> Once generated files compiled cleanly, we gave Claude a concrete list of risky semantic patterns we identified (such as repeated <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">DIM</code> declarations or positional <code class="font-mono text-xs bg-purple-50 text-purple-900 border border-purple-100 px-1.5 py-0.5 rounded">COMMON</code> reads), and it compared the emitted Java side by side with the original UniBasic to catch subtle runtime differences early.</div>
    </div>
  </div>
</div>

## What is this Series About?

Building a transpiler that turns unstructured, dynamically typed code into statically typed Java brings up some of the most interesting problems in software engineering.

This series walks through how we designed and built that transpiler from end to end: lexing and parsing an undocumented language, resolving types across files, rewriting `GOTO`s into structured control flow, rebuilding Java variable scopes, and keeping the codebase healthy at scale.

## The Series Roadmap

Here is what is planned for this series:

1. **[Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/):** A walkthrough of the 7-stage pipeline that turns UniBasic into Java 17, from resolving extensionless sources and inlining includes through parsing, semantic analysis, AST transformation, and Java code emission.
2. **[Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/):** Rewriting immutable syntax trees in small, ordered passes, normalizing language quirks like `IF` expressions, and promoting Java facts like pass-by-reference parameter updates.
3. **[Handling the Unhandleable: Eliminating GOTOs](/en/blog/inside_a_transpiler_eliminating_gotos/):** Turning tangled `GOTO` jumps into structured Java `while` loops, `continue`s, labelled `break`s, method calls, and small state machines across 14 passes.
4. **[Foundations of an Industrial Transpiler](/en/blog/inside_a_transpiler_foundations/):** The core habits that stop a large transpiler from collapsing: separating UniBasic and Java syntax trees, keeping emitters simple, verifying runtime contracts, and enforcing strict code hygiene.
5. **[The Target Runtime for Transpiled Code](/en/blog/inside_a_transpiler_target_runtime/):** Why generated Java needs a supporting runtime library, handling string-number values (`UnibasicValue`), delimited records, pass-by-reference updates, and auto-generated runtime stubs.
6. **[Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/):** Pinpointing parser failures in seconds by recording each statement parser as a nested trace span instead of guessing from Java stack traces.
7. **[Transpiling at Enterprise Scale](/en/blog/inside_a_transpiler_enterprise_scale/):** Handling real production messes across 14,000+ files: filtering non-code files, handling missing call targets, renaming cryptic 1980s identifiers, splitting huge routines below the JVM 64 KB method limit, generating Gradle modules, and keeping whole-repository heap usage under control.

Let's start with Part 1: [Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/).
