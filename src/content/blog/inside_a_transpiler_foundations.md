---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 4): Foundations of an Industrial Transpiler"
description: "Core principles of industrial transpiler engineering: two-tier ASTs, Pratt parsing, dumb emitters, contract-first runtimes, and deterministic builds."
pubDate: 2026-11-25
weight: 2
tags: ["Compiler", "Transpiler", "Architecture", "Parser", "AST", "Clean Code", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 4): Foundations of an Industrial Transpiler"
---

In the [introduction to this series](/en/blog/inside_a_transpiler_introduction/) and [Part 1: Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/), we outlined our mission: building an industrial-grade transpiler to migrate an enterprise codebase of **over 14,000 legacy UniBasic files** to Java 17.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 4 of 7):</strong> After walking through the 7-stage pipeline in <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a>, multi-pass SEMA and Fact Promotion in <a href="/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/" class="underline text-zinc-800 hover:text-black">Part 2</a>, and structured <code class="font-mono text-zinc-800">GOTO</code> elimination in <a href="/en/blog/inside_a_transpiler_eliminating_gotos/" class="underline text-zinc-800 hover:text-black">Part 3</a>, this installment steps back to examine the five engineering principles keeping the transpiler maintainable at 14,000-file scale (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

Transpiling legacy code at this scale takes more than mapping syntax one line at a time. Across parsing, semantic analysis, and `GOTO` elimination, a small set of core design principles is what keeps a large transpiler maintainable as it grows.

---

## The Fragile Prototype Trap

Transpilers look easy to start.

With simple, straight-line code, direct one-to-one translation seems within reach:

```basic
X = 10
PRINT X
```

It is tempting to walk the source syntax and print matching Java strings on the fly:

```java
var x = 10;
System.out.println(x);
```

This makes progress feel fast at first. That feeling breaks down the moment you hit even a small real-world program:

```basic
DIM SCORES(3)
TOTAL = 0
SCORES(1) = 10
GOSUB ADD.SCORE
PRINT TOTAL
STOP

ADD.SCORE:
    TOTAL = TOTAL + SCORES(1)
RETURN
```

Naive one-to-one string printing falls apart right away:

* **Scope Mismatch:** In UniBasic, `ADD.SCORE` is just an address label sharing the main routine's variable scope. In Java, it must become a private method (`addScore()`). Because both the main routine and this method read and update `TOTAL`, `TOTAL` cannot be a local variable (`var total = 0;`). It must be promoted to a class-level instance field (`this.total`).
* **Block Scope Traps:** If a variable is first assigned inside a loop or conditional block, declaring it with `var` inside that block traps it inside Java's curly braces. Code after the block cannot read it.
* **Array Semantics:** UniBasic arrays are 1-indexed, dynamically sized structures, not native 0-indexed Java arrays.

In transpiler engineering, :h[**the first 90% of the syntax represents 10% of the complexity**]. Converters that try to emit Java directly from source syntax quickly turn into an unmaintainable mess of global flags, ad-hoc string replacements, and brittle edge-case patches.

To handle tens of thousands of legacy files, :h[a transpiler cannot just swap syntax strings. It must be built on **strict architectural foundations**].

We organize these foundations into five core pillars:

<div class="grid grid-cols-1 md:grid-cols-2 gap-5 my-8 font-sans">
  <div class="p-6 bg-gradient-to-br from-indigo-50/50 via-white to-white border border-indigo-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-indigo-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-3 mb-3">
        <div class="w-9 h-9 rounded-xl bg-indigo-100/80 border border-indigo-200/60 flex items-center justify-center shrink-0">
          <svg class="w-5 h-5 text-indigo-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="5" r="2"></circle><circle cx="5" cy="19" r="2"></circle><circle cx="19" cy="19" r="2"></circle><path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5m0 0l-7 5m7-5l7 5"></path></svg>
        </div>
        <div>
          <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-indigo-600">Pillar 1</div>
          <div class="font-bold text-[17.5px] font-sans text-zinc-900 leading-snug">Two-Tier ASTs &amp; Modular Syntax</div>
        </div>
      </div>
      <div class="text-[15px] font-sans text-zinc-700 leading-relaxed my-3 space-y-2">
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 text-indigo-800 border border-indigo-200/60 mt-0.5 shrink-0">1.1</span>
          <a href="#11-strict-separation-of-source-and-target-ast" class="hover:text-indigo-900 transition-colors">Strict separation of source &amp; target AST</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 text-indigo-800 border border-indigo-200/60 mt-0.5 shrink-0">1.2</span>
          <a href="#12-composable-statement-dispatch-parsers-transformers--emitters" class="hover:text-indigo-900 transition-colors">Composable statement dispatch</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 text-indigo-800 border border-indigo-200/60 mt-0.5 shrink-0">1.3</span>
          <a href="#13-modular-expression-parsing-via-pratt-parselets" class="hover:text-indigo-900 transition-colors">Pratt parsing for 10+ precedence levels</a>
        </div>
      </div>
    </div>
    <a href="#pillar-1-two-tier-asts--modular-syntax-analysis" class="inline-flex items-center text-sm font-semibold font-sans text-indigo-700 hover:text-indigo-900 transition-colors mt-3 pt-3 border-t border-indigo-100/60">
      <span>Read Pillar 1</span>
      <svg class="ml-1 w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
    </a>
  </div>

  <div class="p-6 bg-gradient-to-br from-purple-50/50 via-white to-white border border-purple-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-purple-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-3 mb-3">
        <div class="w-9 h-9 rounded-xl bg-purple-100/80 border border-purple-200/60 flex items-center justify-center shrink-0">
          <svg class="w-5 h-5 text-purple-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"></path></svg>
        </div>
        <div>
          <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-purple-600">Pillar 2</div>
          <div class="font-bold text-[17.5px] font-sans text-zinc-900 leading-snug">Semantic Analysis via Micro-Rewriters</div>
        </div>
      </div>
      <div class="text-[15px] font-sans text-zinc-700 leading-relaxed my-3 space-y-2">
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">2.1</span>
          <a href="#21-syntax-vs-meaning-never-mix-parsing-with-sema" class="hover:text-purple-900 transition-colors">Syntax vs. meaning isolation</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-purple-100 text-purple-800 border border-purple-200/60 mt-0.5 shrink-0">2.2</span>
          <a href="#22-multi-pass-micro-rewriters-over-a-god-visitor" class="hover:text-purple-900 transition-colors">Composable micro-rewriters over immutable ASTs</a>
        </div>
      </div>
    </div>
    <a href="#pillar-2-semantic-analysis-via-micro-rewriters" class="inline-flex items-center text-sm font-semibold font-sans text-purple-700 hover:text-purple-900 transition-colors mt-3 pt-3 border-t border-purple-100/60">
      <span>Read Pillar 2</span>
      <svg class="ml-1 w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
    </a>
  </div>

  <div class="p-6 bg-gradient-to-br from-amber-50/50 via-white to-white border border-amber-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-amber-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-3 mb-3">
        <div class="w-9 h-9 rounded-xl bg-amber-100/80 border border-amber-200/60 flex items-center justify-center shrink-0">
          <svg class="w-5 h-5 text-amber-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4"></path></svg>
        </div>
        <div>
          <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-amber-600">Pillar 3</div>
          <div class="font-bold text-[17.5px] font-sans text-zinc-900 leading-snug">Zero-Decision Code Emission</div>
        </div>
      </div>
      <div class="text-[15px] font-sans text-zinc-700 leading-relaxed my-3 space-y-2">
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-200/60 mt-0.5 shrink-0">3.1</span>
          <a href="#31-the-smart-emitter-antipattern" class="hover:text-amber-900 transition-colors">The smart emitter antipattern</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-200/60 mt-0.5 shrink-0">3.2</span>
          <a href="#32-the-dumb-emitter-pattern--layout-templates" class="hover:text-amber-900 transition-colors">The dumb emitter pattern &amp; layout templates</a>
        </div>
      </div>
    </div>
    <a href="#pillar-3-zero-decision-code-emission" class="inline-flex items-center text-sm font-semibold font-sans text-amber-700 hover:text-amber-900 transition-colors mt-3 pt-3 border-t border-amber-100/60">
      <span>Read Pillar 3</span>
      <svg class="ml-1 w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
    </a>
  </div>

  <div class="p-6 bg-gradient-to-br from-sky-50/50 via-white to-white border border-sky-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-sky-300 transition-all duration-300">
    <div>
      <div class="flex items-center gap-3 mb-3">
        <div class="w-9 h-9 rounded-xl bg-sky-100/80 border border-sky-200/60 flex items-center justify-center shrink-0">
          <svg class="w-5 h-5 text-sky-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path></svg>
        </div>
        <div>
          <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-sky-600">Pillar 4</div>
          <div class="font-bold text-[17.5px] font-sans text-zinc-900 leading-snug">Decoupled Runtime &amp; Observability</div>
        </div>
      </div>
      <div class="text-[15px] font-sans text-zinc-700 leading-relaxed my-3 space-y-2">
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-sky-100 text-sky-800 border border-sky-200/60 mt-0.5 shrink-0">4.1</span>
          <a href="#41-decoupled-runtime--contract-first-verification" class="hover:text-sky-900 transition-colors">Decoupled runtime &amp; contract verification</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-sky-100 text-sky-800 border border-sky-200/60 mt-0.5 shrink-0">4.2</span>
          <a href="#42-parser-tracing-visibility-over-guesswork" class="hover:text-sky-900 transition-colors">Parser tracing: visibility over guesswork</a>
        </div>
      </div>
    </div>
    <a href="#pillar-4-decoupled-runtime--observability" class="inline-flex items-center text-sm font-semibold font-sans text-sky-700 hover:text-sky-900 transition-colors mt-3 pt-3 border-t border-sky-100/60">
      <span>Read Pillar 4</span>
      <svg class="ml-1 w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
    </a>
  </div>

  <div class="p-6 bg-gradient-to-br from-emerald-50/50 via-white to-white border border-emerald-200/80 rounded-2xl flex flex-col justify-between hover:shadow-md hover:border-emerald-300 transition-all duration-300 md:col-span-2">
    <div>
      <div class="flex items-center gap-3 mb-3">
        <div class="w-9 h-9 rounded-xl bg-emerald-100/80 border border-emerald-200/60 flex items-center justify-center shrink-0">
          <svg class="w-5 h-5 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
        </div>
        <div>
          <div class="text-[11px] font-mono font-bold uppercase tracking-wider text-emerald-600">Pillar 5</div>
          <div class="font-bold text-[17.5px] font-sans text-zinc-900 leading-snug">Engineering Hygiene as an Architectural Requirement</div>
        </div>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 my-3">
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200/60 mt-0.5 shrink-0">5.1</span>
          <a href="#51-one-to-one-test-parity--single-assertion-discipline" class="hover:text-emerald-900 transition-colors text-[14.5px] leading-snug">One-to-one test parity &amp; single-assertion discipline</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200/60 mt-0.5 shrink-0">5.2</span>
          <a href="#52-the-zero-abbreviations-rule" class="hover:text-emerald-900 transition-colors text-[14.5px] leading-snug">The zero-abbreviations rule</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200/60 mt-0.5 shrink-0">5.3</span>
          <a href="#53-deterministic-reproducible-emission" class="hover:text-emerald-900 transition-colors text-[14.5px] leading-snug">Deterministic, reproducible emission</a>
        </div>
        <div class="flex items-start gap-2.5">
          <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[11px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200/60 mt-0.5 shrink-0">5.4</span>
          <a href="#54-enforcing-layer-boundaries-with-archunit" class="hover:text-emerald-900 transition-colors text-[14.5px] leading-snug">Enforcing layer boundaries with ArchUnit</a>
        </div>
      </div>
    </div>
    <a href="#pillar-5-engineering-hygiene-as-an-architectural-requirement" class="inline-flex items-center text-sm font-semibold font-sans text-emerald-700 hover:text-emerald-900 transition-colors mt-3 pt-3 border-t border-emerald-100/60">
      <span>Read Pillar 5</span>
      <svg class="ml-1 w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
    </a>
  </div>
</div>

---

## Pillar 1: Two-Tier ASTs & Modular Syntax Analysis

Before transforming legacy code, the transpiler must parse and model it in its native structure, completely separate from Java concepts. Pillar 1 sets up this foundation through three decoupled layers:

* [**1.1 Strict Separation of Source and Target AST**](#11-strict-separation-of-source-and-target-ast): Keeping two independent, sealed AST hierarchies joined by a dedicated transformer layer.
* [**1.2 Composable Statement Dispatch (Parsers, Transformers & Emitters)**](#12-composable-statement-dispatch-parsers-transformers--emitters): Dispatching compound statements recursively through registry-driven parsers, transformers, and emitters.
* [**1.3 Modular Expression Parsing via Pratt Parselets**](#13-modular-expression-parsing-via-pratt-parselets): Parsing complex expressions across 10+ precedence levels using modular, extensible parselets.

### 1.1 Strict Separation of Source and Target AST

A common mistake in transpiler design is using a single "hybrid" AST where source constructs and target constructs live in the same node types.

In a single hybrid AST, each node has to hold both worlds. An assignment or statement node ends up carrying UniBasic details (such as matrix dimensioning, dynamic multi-value indices, or common block pointers) alongside Java details (such as visibility modifiers, static vs. instance flags, and target types). Every tree pass gets cluttered with defensive checks: is this node still in its source form, or has part of it already been converted to Java? Changes to the source grammar ripple into Java output, and changes to the Java output force changes to the source AST.

In our architecture, the boundary between the source language and target language is absolute. We maintain :h[**two completely independent, sealed AST hierarchies**]:

<div class="my-10 max-w-xl space-y-3 font-sans">
  <div class="flex items-center justify-center">
    <div class="px-4 py-1.5 bg-white border border-zinc-200/90 rounded-lg text-xs font-mono font-semibold text-zinc-700 shadow-xs flex items-center gap-2">
      <span class="w-2 h-2 rounded-full bg-blue-500"></span>
      <span>UniBasic Source Code</span>
    </div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-5 bg-zinc-300"></div>
    <div class="px-3.5 py-1 bg-white border border-zinc-200 rounded-full text-xs font-medium text-zinc-600 shadow-xs flex items-center gap-1.5 -my-1 z-10 font-sans">
      <svg class="w-3.5 h-3.5 text-blue-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Parser &amp; SEMA</span>
    </div>
    <div class="w-0.5 h-5 bg-indigo-300"></div>
  </div>
  <div class="p-5 bg-white border border-indigo-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-2">
      <span class="font-mono text-xs font-bold text-indigo-700 bg-indigo-50 px-2.5 py-1 rounded-md border border-indigo-100">source.ast</span>
      <span class="text-xs text-zinc-500 font-mono uppercase tracking-wider">Source AST</span>
    </div>
    <div class="text-[15px] font-bold font-sans text-zinc-900 mb-1">UniBasic Language Hierarchy</div>
    <div class="text-[14px] font-sans text-zinc-600 leading-relaxed">Models legacy syntax exclusively (<code>Statement.If</code>, <code>Statement.MatRead</code>, <code>Expression.FieldAccess</code>). Contains zero Java references.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-6 bg-indigo-300"></div>
    <div class="px-4 py-1.5 bg-white border border-purple-200 rounded-full text-xs font-semibold text-purple-700 shadow-xs flex items-center gap-1.5 -my-1 z-10 font-sans">
      <svg class="w-3.5 h-3.5 text-purple-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Transformer Layer (The Architectural Bridge)</span>
    </div>
    <div class="w-0.5 h-6 bg-emerald-300"></div>
  </div>
  <div class="p-5 bg-white border border-emerald-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-2">
      <span class="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-100">target.ast</span>
      <span class="text-xs text-zinc-500 font-mono uppercase tracking-wider">Target AST</span>
    </div>
    <div class="text-[15px] font-bold font-sans text-zinc-900 mb-1">Java 17 Language Hierarchy</div>
    <div class="text-[14px] font-sans text-zinc-600 leading-relaxed">Pure representation of target Java constructs (<code>Statement.Class</code>, <code>Statement.Method</code>, <code>Statement.LocalDeclaration</code>). Contains zero legacy concepts.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-5 bg-emerald-300"></div>
    <div class="px-3.5 py-1 bg-white border border-zinc-200 rounded-full text-xs font-medium text-zinc-600 shadow-xs flex items-center gap-1.5 -my-1 z-10 font-sans">
      <svg class="w-3.5 h-3.5 text-emerald-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Fact Promotion &amp; Pure Emitter</span>
    </div>
    <div class="w-0.5 h-5 bg-zinc-300"></div>
  </div>
  <div class="flex items-center justify-center">
    <div class="px-4 py-1.5 bg-emerald-50 border border-emerald-200/90 rounded-lg text-xs font-mono font-semibold text-emerald-800 shadow-xs flex items-center gap-2">
      <span class="w-2 h-2 rounded-full bg-emerald-500"></span>
      <span>Formatted Java 17 Code</span>
    </div>
  </div>
</div>

* **The Source AST (`source.ast`):** Models only the grammar and semantics of UniBasic. It contains sealed records like `Statement.If`, `Statement.MatRead`, `Statement.GoSub`, and `Expression.FieldAccess`. It knows nothing about Java, classes, visibility modifiers, or JVM types.
* **The Target AST (`target.ast`):** Models the structure of Java 17. It contains sealed records like `Statement.Class`, `Statement.Method`, `Statement.LocalDeclaration` and `Statement.TryCatch`. It knows nothing about UniBasic syntax or legacy semantics.
* **The Transformer Layer (`com.unibasictojava.transpiler.transformer`):** :h[The bridge between the two worlds.] A set of focused transformers (`StatementsTransformer`, `ExpressionTransformer`, `CallTransformer`, and others) converts the analyzed and enriched Source AST into a clean Target AST.

Once a program crosses this bridge, :h[no source AST node ever appears in the pipeline again]. Keeping the two ASTs strictly separate ensures that UniBasic grammar changes never affect Java code emission, and improvements to Java output never complicate source parsing.

### 1.2 Composable Statement Dispatch (Parsers, Transformers & Emitters)

A common trap in parser, transformer, and emitter design is a monolithic `switch` statement dispatching every keyword or AST node inside one growing class. Every new construct edits that central file, creates merge conflicts, and forces brittle unit tests.

Instead, our architecture keeps statement handling strictly additive and registry-driven across all three stages:

* **Additive Parser Registry (`StatementParser` & `StatementParserRegistry`):** Each keyword-led construct lives in its own isolated parser (`IfParser`, `ForParser`, `LoopParser`, `BeginCaseParser`), registered by `TokenType`. Adding a new UniBasic construct only means writing a focused class and registering it. Compound parsers receive `StatementParser` at construction so nested blocks delegate straight back to the single entry point without duplicate parsing loops.
* **Transformer Mirror (`StatementsTransformer` & `StatementsTransformerRegistry`):** The Transformer layer uses the exact same composition model over concrete Source AST classes (`Statement.If.class`, `Statement.Loop.class`). When `IfTransformer` converts a `THEN` branch, it delegates recursively back to `StatementsTransformer`.
* **Emitter Mirror (`StatementsEmitter` & `StatementsEmitterRegistry`):** The Emitter stage repeats the pattern over Target AST classes (`Statement.If.class`, `Statement.For.class`). Compound emitters such as `IfEmitter` and `ForEmitter` receive `StatementsEmitter` at construction and call back into `StatementsEmitter.emitAll(...)` for nested bodies.

:h[This three-stage symmetry keeps the pipeline easy to navigate]: whether parsing UniBasic tokens, converting Source AST to Target AST, or printing formatted Java, every stage separates statement dispatch from individual construct logic using the same composable registry pattern. (See Part 1 for full code walkthroughs of [Statement Dispatch & Parser Registry](/en/blog/inside_a_transpiler_architecture/#4-statement-dispatch-statementparser-and-the-parser-registry), [Inside a Transformer](/en/blog/inside_a_transpiler_architecture/#3-inside-a-transformer-transforming-unibasic-to-java), and [Emitters and Templates](/en/blog/inside_a_transpiler_architecture/#2-the-two-tier-architecture-emitters-and-templates).)

### 1.3 Modular Expression Parsing via Pratt Parselets

While statements start with predictable keywords, UniBasic expressions span 10+ operator precedence levels. Standard recursive descent hardcodes each precedence level as a separate method chain (`parseOr() -> parseAnd() -> ... -> parsePrimary()`), so shifting precedence or adding an operator forces structural edits across the call chain.

Our transpiler avoids that rigidity by using **Pratt parsing (Top-Down Operator Precedence)**, encoding precedence as data rather than control flow:

* **Precedence as a Numeric Floor:** A single loop in `ExpressionParser` compares the next operator's numeric `Precedence` against the current floor, stopping automatically when an operator binds more weakly.
* **Reusable Prefix and Infix Parselets (`ParseletRegistry`):** Token roles live in small `PrefixParselet` and `InfixParselet` implementations. Standard binary operators share a parameterized `BinaryOperatorParselet`, so :h[adding an operator or literal means registering it in `ParseletRegistry` with zero changes to the parsing loop].

(See [Part 1: Pratt Parsing for Expressions](/en/blog/inside_a_transpiler_architecture/#3-pratt-parsing-for-expressions) for the `ExpressionParser` loop, parselet classes, and precedence table.)

---

## Pillar 2: Semantic Analysis via Micro-Rewriters

Once the parser builds a syntax tree, the transpiler has to figure out what the code means. Pillar 2 splits semantic analysis around two core ideas:

* [**2.1 Syntax vs. Meaning (Never Mix Parsing with SEMA)**](#21-syntax-vs-meaning-never-mix-parsing-with-sema): Separating syntax checking from meaning so files parse in parallel without cross-file locks.
* [**2.2 Multi-Pass Micro-Rewriters (Over a "God Visitor")**](#22-multi-pass-micro-rewriters-over-a-god-visitor): Replacing one giant visitor with small, single-purpose micro-rewriters over immutable ASTs.

### 2.1 Syntax vs. Meaning (Never Mix Parsing with SEMA)

A parser has one job: verify grammar and emit a syntax-only Source AST. :h[Assigning **meaning** to that syntax belongs strictly to **Semantic Analysis (SEMA)**].

Mixing semantics into parsing breaks down quickly in legacy languages like UniBasic:

1. **Syntactic Ambiguity Needs Broader Context:** Constructs like `RESULT = VALUE(INDEX)` (array lookup vs. function call) and `TOTAL = 100` (local variable vs. shared `COMMON` memory) look identical syntactically, and the declaring `DIM`, `COMMON`, or `$INCLUDE` statement may live far away from the usage.
2. **Isolation Unlocks Parallel Parsing:** Because syntax parsing never touches symbol tables or external program graphs, :h[all 14,000+ files parse independently in parallel across all CPU cores in seconds].

### 2.2 Multi-Pass Micro-Rewriters (Over a "God Visitor")

**The "God Visitor" Antipattern in SEMA**

Many transpilers run semantic analysis inside one huge "God Visitor": a multi-thousand-line class that walks the entire AST while juggling internal stacks for scopes, labels, common blocks, and types all at once.

God Visitors are hard to test and maintain. Fixing dimensioned array indexing inside a loop can break variable scoping or label resolution somewhere else because every rule shares the same mutable traversal state and visitor methods.

**The Solution: Multi-Pass Micro-Rewriters**

Instead of one giant visitor, SEMA runs as a pipeline of focused :h[**Micro-Rewriters**] over immutable Source ASTs. Each pass implements a single semantic rule (such as disambiguating `DIM` array accesses, binding `COMMON` shared state, or dropping redundant local `DIM` declarations on `MAT` parameters) and emits a fresh `UnibasicProgram` without mutating the tree in place. (See [Part 2: Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/#the-5-design-principles-of-the-rewrite-engine) for the full 34-pass SEMA design, `StatementRewriteVisitor`, and concrete rewriters.)

**Why Micro-Passes Win**

1. **Small, Isolated Tests:** Each micro-rewriter can be tested in isolation with 10-15 lines of unit tests verifying a single rewrite rule (for example, verifying `DIM` access rewriting without configuring common blocks or GOTO analyzers).
2. **Independent Passes:** Passes can be reordered, inserted, or edited on their own without breaking unrelated semantic checks.
3. **Immutability and Isolation:** Because rewriters produce fresh AST nodes rather than mutating trees in-place, one pass cannot accidentally corrupt the state of another.

---

## Pillar 3: Zero-Decision Code Emission

The final stage of the transpiler is emitting the Target AST into formatted Java source text.

The cardinal rule for emitters:

> :h[**If the emitter is making decisions, your architecture has failed.**]

The emitter should be a **pure printer**. Its only job is to walk the Target AST and print formatted text: indentation, semicolons, and curly braces. Pillar 3 enforces this split with two rules:

* [**3.1 The “Smart Emitter” Antipattern**](#31-the-smart-emitter-antipattern): Why keeping transpiler state, type checks, or scope decisions inside emitters makes code emission fragile.
* [**3.2 The Dumb Emitter Pattern & Layout Templates**](#32-the-dumb-emitter-pattern--layout-templates): Using zero-decision AST printers that delegate formatting to reusable layout templates.

### 3.1 The "Smart Emitter" Antipattern

In fragile prototypes, the emitter is often the "dumping ground" for unresolved logic. Because earlier stages failed to determine variable scope or decide whether something is a field or a local, the emitter tries to figure it out on the fly:

```java
// ANTIPATTERN: A "smart" emitter trying to resolve semantics during text emission
public void emitAssignment(AssignmentNode node, StringBuilder sb) {
    if (this.isField(node.getName())) {
        sb.append("this.").append(node.getName());
    } else if (!this.isDeclared(node.getName())) {
        sb.append("var ").append(node.getName());
        this.markDeclared(node.getName());
    } else {
        sb.append(node.getName());
    }
    sb.append(" = ").append(emitExpression(node.getValue())).append(";\n");
}
```

Letting the emitter make semantic decisions creates four problems:

1. **Mixed Responsibilities:** An emitter has one job: print AST nodes into formatted text. When it also resolves variable scoping, promotes fields, or tracks declarations, formatting gets tangled with semantic analysis.
2. **Target AST Changes Break Emitters:** When Target AST definitions change, smart emitters have to be rewritten because their semantic logic is mixed with formatting. A dumb emitter only prints the node it is given.
3. **Scattered Translation Rules:** Language rules get split across printer classes and string builders instead of living in clear AST passes.
4. **Hard to Unit Test:** You cannot unit test formatting without setting up or mocking the transpiler state (symbol scopes, declared variable registries, and enclosing blocks).

### 3.2 The Dumb Emitter Pattern & Layout Templates

In our transpiler, all semantic decisions (scoping, field promotions, parentheses wrapping, type conversions, and imports) are already resolved and written into Target AST nodes *before* the emitter runs.

Notice how simple and dumb the corresponding emitters become:

```java
// Base Emitter: Coordinates emission and automatic statement termination
public abstract class Emitter {

    public final Template emit(Statement statement) {
        Template template = this.emitStatement(statement);
        return this.needsStatementTerminator() ? template.addStatementTerminator() : template; // [!code focus]
    }

    protected abstract Template emitStatement(Statement statement);

    protected abstract boolean needsStatementTerminator(); // [!code focus]
}

// AssignmentEmitter: Zero decisions. Delegates layout and declares terminator requirement.
public final class AssignmentEmitter extends Emitter {

    @Override
    protected Template emitStatement(Statement statement) {
        Statement.Assignment assignment = (Statement.Assignment) statement;
        return FixedLayoutTemplate.assignment( // [!code focus]
                expressionEmitter.emit(assignment.target()), // [!code focus]
                expressionEmitter.emit(assignment.value()) // [!code focus]
        ); // [!code focus]
    }

    @Override
    protected boolean needsStatementTerminator() {
        return true; // [!code focus]
    }
}
```

<div class="not-prose my-6 rounded-xl border border-amber-200/80 bg-amber-50/40 p-5 font-sans space-y-3">
  <div class="text-sm font-bold text-zinc-900">Separating Emitters from Layout Templates</div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed m-0">
    Emitters do not build strings or append delimiters directly. Instead, they pass formatting to <strong>Layout Templates</strong> (such as <code>FixedLayoutTemplate</code>). This split gives three architectural benefits:
  </p>
  <ul class="list-disc pl-5 text-[14.5px] text-zinc-700 space-y-2 m-0">
    <li><strong>1. Composable Layouts Over String Buffers:</strong> Rather than appending to a mutable <code>StringBuilder</code>, emitters build composable <code>Template</code> trees (<code>FixedLayoutTemplate.group(inner)</code>, <code>logicalNot(operand)</code>, <code>CommaSeparatedTemplate</code>) where indentation depth passes down on demand via <code>child.render(depth + 1)</code>.</li>
    <li><strong>2. Clean Statement Termination via <code>needsStatementTerminator</code>:</strong> Simple Java statements require a trailing semicolon while braced compound blocks do not. Returning a <code>Template</code> lets the base <code>Emitter</code> apply <code>template.addStatementTerminator()</code> consistently from one place.</li>
    <li><strong>3. Independent Testability:</strong> Layout templates can be unit tested using dummy text without Target AST nodes, and emitters can be tested purely for AST delegation without brittle whitespace assertions.</li>
  </ul>
</div>

Here is what the layout template behind `AssignmentEmitter` actually looks like inside `FixedLayoutTemplate`:

```java
public final class FixedLayoutTemplate {

    public static Template assignment(Template target, Template value) {
        return new AssignmentTemplate(target, value);
    }

    public static Template localDeclaration(Template target, Template value) {
        return new LocalDeclarationTemplate(new AssignmentTemplate(target, value));
    }

    private record AssignmentTemplate(Template target, Template value) implements Template {
        @Override
        public String render(int depth) {
            return target.render(depth) + " = " + value.render(depth);
        }
    }

    private record LocalDeclarationTemplate(AssignmentTemplate assignment) implements Template {
        @Override
        public String render(int depth) {
            return "var " + assignment.render(depth);
        }
    }
}
```

Notice how `AssignmentTemplate` does not emit a trailing `;` itself. That lets `LocalDeclarationTemplate` compose it into `"var " + assignment.render(depth)`, lets `ForEmitter` reuse `FixedLayoutTemplate.assignment(...)` inside the increment clause of a `for` loop without a semicolon, and lets `AssignmentEmitter` get its semicolon automatically from `Emitter` via `addStatementTerminator()`.

If a variable needs to be emitted as `this.total = ...`, upstream passes rewrite the assignment target into an `Expression.FieldReference("total")` before it ever reaches the emitter. If it is a new local variable, upstream passes rewrite it into a `Statement.LocalDeclaration`.

:h[The emitter never checks state or makes decisions.] It simply asks child emitters to render the target and value, and wraps them in a layout template.

---

## Pillar 4: Decoupled Runtime & Observability

Transpiling 14,000 files takes strict safety checks and fast failure diagnostics. Pillar 4 covers runtime reliability and debugging through two mechanisms:

* [**4.1 Decoupled Runtime & Contract-First Verification**](#41-decoupled-runtime--contract-first-verification): Preventing runtime contract drift across Gradle modules using candidate modeling and reflection-based verification.
* [**4.2 Parser Tracing: Visibility Over Guesswork**](#42-parser-tracing-visibility-over-guesswork): Finding syntax failures quickly using hierarchical span tracking.

### 4.1 Decoupled Runtime & Contract-First Verification

:h[A transpiler should not try to convert every legacy construct directly into raw target-language primitives.]

In UniBasic, an assignment like `REC<1, 2> = "ACTIVE"` modifies the second value of the first field in a dynamic multi-value string. If the transpiler inlined all the string splitting, delimiter scanning, bounds checks, and allocations directly into every emitted Java method, the output would be bloated and unreadable.

Instead, the transpiler emits calls to a dedicated **Runtime Library** (`com.unibasic.runtime`). The runtime acts as the target language's standard library, providing:
* **`UnibasicValue`:** The universal reference cell supporting string/number duality and pass-by-reference updates.
* **Dynamic Multi-Value Helpers:** Delimiter extraction and mutation routines (`extractField`, `replaceField`).
* **Session State Management:** Coordinated state handling for inter-program `COMMON` memory blocks.

**Contract Drift: The Distributed Library Danger**

A major risk with a separate runtime library is **contract drift**: the transpiler emits calls to a runtime method expecting four arguments, while someone changes the runtime method to take five arguments. Without checks, this mismatch is only caught when compiling the emitted Java.

To prevent drift, our build enforces an explicit :h[**Contract-First Verification** mechanism across three dedicated Gradle modules] (covered in detail in [Part 5: Contract-First Development and Automated Stub Generation](/en/blog/inside_a_transpiler_target_runtime/#contract-first-development-and-automated-stub-generation)):

<div class="my-10 max-w-xl space-y-4 font-sans">
  <div class="p-5 bg-white border border-blue-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-2">
      <span class="font-mono text-xs font-bold text-blue-700 bg-blue-50 px-2.5 py-1 rounded-md border border-blue-100">:transpiler</span>
      <span class="text-xs text-zinc-500 font-mono uppercase tracking-wider">Module</span>
    </div>
    <div class="text-[15px] font-bold font-sans text-zinc-900 mb-1">Models Runtime Call Candidates</div>
    <div class="text-[14px] font-sans text-zinc-600 leading-relaxed">Represents runtime calls as explicit candidates (such as <code>SubstringAccessCandidate</code>) instead of generating method calls that are scattered across transformers.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-6 bg-blue-300"></div>
    <div class="px-3.5 py-1 bg-white border border-zinc-200 rounded-full text-xs font-medium text-zinc-600 shadow-xs flex items-center gap-1.5 -my-1 z-10 font-sans">
      <svg class="w-3.5 h-3.5 text-blue-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>inspects candidates via reflection</span>
    </div>
    <div class="w-0.5 h-6 bg-amber-300"></div>
  </div>
  <div class="p-5 bg-white border border-amber-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-2">
      <span class="font-mono text-xs font-bold text-amber-700 bg-amber-50 px-2.5 py-1 rounded-md border border-amber-100">:tools</span>
      <span class="text-xs text-zinc-500 font-mono uppercase tracking-wider">Module</span>
    </div>
    <div class="text-[15px] font-bold font-sans text-zinc-900 mb-1">Generates Runtime Method Stubs</div>
    <div class="text-[14px] font-sans text-zinc-600 leading-relaxed">Inspects candidate targets across the transpiler and generates formal method descriptor stubs and contracts.</div>
  </div>
  <div class="flex flex-col items-center">
    <div class="w-0.5 h-6 bg-amber-300"></div>
    <div class="px-3.5 py-1 bg-white border border-zinc-200 rounded-full text-xs font-medium text-zinc-600 shadow-xs flex items-center gap-1.5 -my-1 z-10 font-sans">
      <svg class="w-3.5 h-3.5 text-emerald-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>verifies signature parity via reflection</span>
    </div>
    <div class="w-0.5 h-6 bg-emerald-300"></div>
  </div>
  <div class="p-5 bg-white border border-emerald-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-2">
      <span class="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-100">:runtime</span>
      <span class="text-xs text-zinc-500 font-mono uppercase tracking-wider">Module</span>
    </div>
    <div class="text-[15px] font-bold font-sans text-zinc-900 mb-1">Handwritten Runtime Library</div>
    <div class="text-[14px] font-sans text-zinc-600 leading-relaxed">Houses <code>UnibasicRuntime</code>. Automatically validates signature parity in <code>RuntimeContractTest</code>, failing the build immediately if any contract drifts.</div>
  </div>
</div>

The transpiler ensures runtime calls are represented as explicit candidates:

```java
// Candidate representing X[start, length] -> UnibasicRuntime.substring(x, start, length)
public record SubstringAccessCandidate(SubstringAccess substringAccess) implements EligibleForRuntimeCall {
    @Override
    public RuntimeTarget runtimeTarget() {
        return new RuntimeTarget(RuntimeClass.UNIBASIC_RUNTIME, "substring", JavaType.UNIBASIC_VALUE); // [!code focus]
    }

    // ... argument extraction and candidate methods omitted ...
}
```

* **`:transpiler` Models Runtime Candidates:** Rather than generating method calls that are scattered across transformers, the transpiler models each runtime operation as a candidate implementing `EligibleForRuntimeCall` (such as `SubstringAccessCandidate`).
* **`:tools` inspects candidates and generates stubs:** A separate Gradle module inspects candidate classes via reflection and generates formal stub descriptors capturing every expected method signature.
* **`:runtime` verifies contracts against the stubs:** Another Gradle module houses the actual handwritten runtime library and validates signature parity via reflection in `RuntimeContractTest`. Any mismatch fails the build immediately.

### 4.2 Parser Tracing: Visibility Over Guesswork

When parsing 14,000 files spanning millions of lines of legacy code, treating the parser as a black box slows everything down. If parsing fails hundreds of lines into nested conditional blocks, loops, and labels, a normal Java stack trace does not help much. It shows the exact token where the cursor stopped, not how the parser got there or which grammar rule it was trying to match.

To debug parser failures quickly, the transpiler includes a built-in trace tool (`ParserTrace`):

* **What is a Span?** A span records one run of a statement parser: the parser class (such as `IfParser` or `AssignmentParser`), its nesting depth, the start token, and the end token.
* **What is a Trace?** A trace is the ordered, hierarchical timeline of active and finished spans for one source file.
* **Statement-Only Instrumentation:** Tracing instruments statement parsers only (via `openSpan` and `closeSpan` in `StatementParserRegistry`). Expression parsing is left untraced, keeping Pratt parsing fast without extra allocations across millions of math and identifier tokens.
* **Sealed on Failure:** When a `ParseException` occurs, all currently open spans are sealed (`sealOnFailure`) and attached directly to the exception.

When run with the `--trace` flag, the transpiler CLI prints an indented breakdown of the active parse path down to the point of failure:

```text
  SubroutineParser                     SUBROUTINE → PRINT  (line 1 → 7)
    AssignmentParser                     INVOICE.TOTAL → IF  (line 2 → 3)
    IfParser                             IF → SHIP.RATE  (line 3 → 6)
      AssignmentParser                     INVOICE.TOTAL → END  (line 4 → 5)
    AssignmentParser                     SHIP.RATE → PRINT  (line 6 → 7)
```

Instead of stepping through thousands of tokens in an interactive debugger, :h[an engineer can diagnose the failure in seconds simply by reading the trace bottom-up].

Reading from the bottom up immediately shows the innermost statement parser running when parsing failed. Comparing the start and end tokens of each span shows how far the cursor advanced, whether a child parser ate a delimiter, or which enclosing block missed its closing keyword.

---

## Pillar 5: Engineering Hygiene as an Architectural Requirement

In regular application code, teams often live with small compromises: a few missed edge-case tests, a short variable abbreviation, or non-deterministic hash iteration.

In transpiler engineering, :h[**code hygiene is an architectural requirement**]. When your code walks and rewrites thousands of syntax trees, unclear names, blurred stage boundaries, or weak tests slow every change down. Pillar 5 enforces this discipline through four rules:

* [**5.1 One-to-One Test Parity & Single-Assertion Discipline**](#51-one-to-one-test-parity--single-assertion-discipline): Mirroring every production class with an isolated test class where each test asserts exactly one behavior.
* [**5.2 The Zero-Abbreviations Rule**](#52-the-zero-abbreviations-rule): Replacing short abbreviations (`ctx`, `buf`, `stmt`) with full, searchable names.
* [**5.3 Deterministic, Reproducible Emission**](#53-deterministic-reproducible-emission): Enforcing alphabetical sorting of fields, methods, and imports to guarantee byte-identical code emission.
* [**5.4 Enforcing Layer Boundaries with ArchUnit**](#54-enforcing-layer-boundaries-with-archunit): Checking pipeline stage dependencies automatically in tests to prevent architectural decay.

### 5.1 One-to-One Test Parity & Single-Assertion Discipline

Every single production class has an exact corresponding test class. Furthermore, each test method asserts **exactly one behavior** and is named as a complete, readable sentence:

```java
@Test
void tokenizesWholeNumberLiteralAsConstantExpression() {
    Token token = lexer.next();
    assertThat(token.type()).isEqualTo(TokenType.WholeNumberLiteral);
}

@Test
void wrapsConditionInTruthyCheckWhenExpressionIsNotBoolean() {
    Statement.If result = rewriter.rewrite(unwrappedIfStatement);
    assertThat(result.condition()).isInstanceOf(Expression.TruthyCheck.class);
}
```

When a test fails, you don't need a debugger to know what broke. The test name is an executable specification.

### 5.2 The Zero-Abbreviations Rule

You will not find variables named `ctx`, `buf`, `stmt`, `pos`, or `idx` in our codebase. They are always named:
* `cursorContext`
* `tokenBuffer`
* `statement`
* `currentPosition`
* `parameterIndex`

Transpilers already have plenty of dense concepts (spans, parselets, AST visitors, precedence levels). Clear, full names remove guesswork.

### 5.3 Deterministic, Reproducible Emission

:h[If you run the transpiler over 14,000 files today, and run it again tomorrow with no source changes, the output must be **byte-identical**.]

If your transpiler iterates over standard Java `HashSet`s or `HashMap`s when collecting fields or methods, output order can shift between runs. Across 14,000 files, non-deterministic order creates millions of lines of fake differences in version control.

We enforce strict deterministic ordering everywhere:
* **Instance Fields:** Sorted alphabetically across generated classes.
* **Methods and Subroutines:** Private label methods and public methods sorted alphabetically.
* **Imports:** Collected and sorted deterministically.

### 5.4 Enforcing Layer Boundaries with ArchUnit

In a 7-stage pipeline, stage isolation is easy to promise on a whiteboard and easy to erode over time under deadline pressure. Rather than relying only on code reviews, we enforce our stage dependencies automatically in tests using [ArchUnit](https://www.archunit.org/).

The test maps each pipeline stage to a layer and states which layers it is allowed to use:

```java
// Note: Code trimmed for brevity
private static final String SOURCE_AST        = "SourceAst";
private static final String SEMANTIC_ANALYSIS = "SemanticAnalysis";
private static final String TARGET_AST        = "TargetAst";
private static final String FACT_PROMOTER     = "FactPromoter";
private static final String SOURCE_SUPPORT    = "SourceSupport";
private static final String TARGET_SUPPORT    = "TargetSupport";

layeredArchitecture()
        .consideringOnlyDependenciesInLayers()
        .layer(SEMANTIC_ANALYSIS).definedBy(packageAndSubpackagesOf(SemanticAnalyser.class))
        .layer(SOURCE_SUPPORT).definedBy(
                packageOnlyOf(SourceMarker.class),
                packageAndSubpackagesOf(UnibasicType.class),
                packageAndSubpackagesOf(StandardLibraryFunction.class))
        // ... other pipeline and support layers
        .whereLayer(SEMANTIC_ANALYSIS).mayOnlyAccessLayers(SOURCE_AST, SOURCE_SUPPORT)
        .whereLayer(FACT_PROMOTER).mayOnlyAccessLayers(TARGET_AST, TARGET_SUPPORT)
        // ... rules for other stages
        .check(classes);
```

Making these dependency rules executable gives the team three immediate benefits:

* **Prevents or delays architectural decay:** If someone accidentally imports a Java `TargetAst` or `Emitter` type inside SEMA, or lets the `Transformer` reach into an emitter class, the test suite fails immediately rather than letting coupling creep in unnoticed.
* **Makes layer boundaries unmistakable to newcomers:** Any new engineer joining the codebase can open this single test and know immediately that `SEMANTIC_ANALYSIS` may only access `SOURCE_AST` and `SOURCE_SUPPORT` (never `Transformer` or `TargetAst`), `Transformer` bridges `SOURCE_AST` and `TARGET_AST` without depending on `Emitter`, and `FACT_PROMOTER` stays strictly on the target side (`TARGET_AST` and `TARGET_SUPPORT`).
* **Survives package refactors:** Because each layer derives its package from a class inside it (`packageAndSubpackagesOf(SemanticAnalyser.class)`), moving or renaming a package carries the rule along with it.

---

## Summary

Building an industrial-grade transpiler comes down to drawing clean boundaries across five core pillars:

1. [**Pillar 1: Two-Tier ASTs & Modular Syntax Analysis**](#pillar-1-two-tier-asts--modular-syntax-analysis): Keep two separate AST hierarchies joined by a dedicated transformer layer, paired with recursive statement registries and Pratt parselets for 10+ precedence levels.
2. [**Pillar 2: Semantic Analysis via Micro-Rewriters**](#pillar-2-semantic-analysis-via-micro-rewriters): Never mix parsing with meaning; isolate syntax parsing so files parse in parallel, and resolve language rules through small micro-rewriters over immutable trees.
3. [**Pillar 3: Zero-Decision Code Emission**](#pillar-3-zero-decision-code-emission): Enforce pure string printers that delegate formatting to layout templates, keeping emitters dumb and free of transpiler state.
4. [**Pillar 4: Decoupled Runtime & Observability**](#pillar-4-decoupled-runtime--observability): Prevent contract drift through reflective verification across Gradle modules, and diagnose parser failures quickly with span-based tracing.
5. [**Pillar 5: Engineering Hygiene as an Architectural Requirement**](#pillar-5-engineering-hygiene-as-an-architectural-requirement): Enforce deterministic output, zero abbreviations, one-to-one test parity, and ArchUnit-verified layer boundaries across the entire transpiler codebase.

In the next installment of this series, we will examine the runtime layer: [**Inside a Transpiler (Part 5): The Target Runtime for Transpiled Code**](/en/blog/inside_a_transpiler_target_runtime/): why generated code needs a dedicated target runtime to match legacy dynamic behavior, and how runtime candidates drive contract-first stub generation.
