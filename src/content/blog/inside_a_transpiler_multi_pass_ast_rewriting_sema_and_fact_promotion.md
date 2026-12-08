---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 2): Multi-Pass AST Rewriting: SEMA and Fact Promotion"
description: "How multi-pass immutable AST rewriting in Java bridges legacy procedural semantics and JVM constraints across SEMA and Fact Promotion."
pubDate: "2026-11-24"
weight: 2
tags: ["Compilers", "Transpiler", "AST", "Architecture", "Java", "JVM", "Legacy Modernization"]
draft: false
caption: "Inside a Transpiler (Part 2): Multi-Pass AST Rewriting: SEMA and Fact Promotion"
---

In [Part 1: Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/), we went through the seven-stage transpilation pipeline that converts legacy UniBasic code into clean Java 17. We saw that turning a tricky, dynamically typed procedural language into statically typed object-oriented code takes far more than parsing and string templates.

The real brains of the transpiler live in its **multi-pass AST rewriting engine**.

A parser's only job is matching grammar rules and building an initial syntax tree. It only sees the file in front of it: it does not know whether a subroutine in another file expects three arguments or five, whether a variable name is an alias for a dimensioned array, or whether a variable assigned inside an `IF` block must stay visible after the `END`.

At the same time, under our **Dumb Emitters** rule, the code generator should never figure out types or scopes on the fly. If the emitter has to decide whether to declare a variable, fix a method name clash, or wrap an expression in a type conversion, the code turns into spaghetti fast.

All of that cleanup happens across two separate multi-pass rewrite pipelines:
1. **Semantic Analysis (SEMA)** on the **Source AST** (running 17 ordered passes).
2. **Fact Promotion** on the **Target AST** (running 16 ordered passes).

In this article, we look at how our Abstract Syntax Tree is modeled in modern Java, why we chose heap-allocated immutable nodes over flat memory buffers, why SEMA and Fact Promotion stay strictly separate, and how small rewrite passes solve tricky language mismatches with concrete examples.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 2 of 7):</strong> In <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Transpiler Architecture</a>, we went through the 7-stage pipeline from extensionless source discovery and Pratt parsing to dumb code emission. This part zooms into the two multi-pass rewrite stages, <strong>SEMA</strong> and <strong>Fact Promotion</strong>, that bridge UniBasic behavior and Java 17 rules (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Modeling the Abstract Syntax Tree in Modern Java

Modern Java provides language features that make writing an industrial transpiler remarkably clean: **sealed interfaces**, **records**, and **pattern matching**.

Our syntax tree is split into two completely isolated packages:
* `com.unibasictojava.transpiler.source.ast.*` (Source AST)
* `com.unibasictojava.transpiler.target.ast.*` (Target AST)

Each domain represents its respective language through sealed type hierarchies and immutable records:

```java
public sealed interface Statement
        permits Statement.If, Statement.Assignment, Statement.Call, Statement.For /* ... */ {
    
    void accept(StatementVisitor visitor);
    Statement accept(StatementRewriteVisitor visitor);

    record If(
            Expression condition,
            List<Statement> thenBody,
            List<Statement> elseBody
    ) implements Statement {
        @Override
        public void accept(StatementVisitor visitor) {
            visitor.visit(this);
        }

        @Override
        public Statement accept(StatementRewriteVisitor visitor) {
            return visitor.visit(this);
        }
    }

    record Assignment(Expression target, Expression value) implements Statement {
        @Override
        public void accept(StatementVisitor visitor) {
            visitor.visit(this);
        }

        @Override
        public Statement accept(StatementRewriteVisitor visitor) {
            return visitor.visit(this);
        }
    }
}
```

This structure gives us two major benefits:
1. **Complete Compile-Time Checks:** When pattern matching over a sealed interface, `javac` guarantees that every case is handled. When we add a new UniBasic statement node, the compiler immediately points to every visitor or rewriter that needs updating.
2. **Clean Visitor Separation:** AST records hold zero logic. They store tree data and dispatch to external visitors through two `accept()` methods: `void accept(StatementVisitor)` for read-only scans (like collecting types or building symbol tables) and `Statement accept(StatementRewriteVisitor)` for rewrite passes that return updated trees.

---

## Why Heap-Allocated Nodes Instead of a Cache-Aligned AST?

In systems compilers (like C++, Rust, or Zig toolchains), engineers often use **Data-Oriented Design (DoD)**. Instead of allocating object graphs on the heap, those compilers pack AST nodes into flat memory arrays, arenas, or index pools.

Storing nodes side-by-side in memory improves CPU cache usage, reduces pointer chasing, and lowers allocation overhead.

So why did we choose ordinary, heap-allocated Java records instead of a flat memory arena?

<div class="my-8 p-6 bg-gradient-to-br from-amber-50/60 via-white to-white border border-amber-200/80 rounded-2xl font-sans shadow-xs">
  <div class="flex items-center gap-3 mb-3">
    <div class="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center text-amber-700 font-bold text-sm">!</div>
    <span class="text-xs font-bold tracking-wider text-amber-900 uppercase">Avoiding Accidental Complexity</span>
  </div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed mb-0">
    Flat arena buffers add a lot of code complexity because every child reference becomes an integer offset in a pre-allocated pool. When you are already reverse-engineering an undocumented language across 14,000 production files, managing low-level buffer offsets adds unnecessary mental overhead. <strong>Developer speed, flexible models, and compile-time type safety mattered far more than CPU cache layout.</strong> With our current design (<a href="/en/blog/inside_a_transpiler_architecture/" class="underline font-medium text-amber-900 hover:text-amber-700">covered in Part 1</a>), we already transpile 14,000 files in 75 to 80 seconds, including writing all Java files to disk.
  </p>
</div>

Arena-based ASTs make sense in latency-critical compilers to avoid pointer chasing, but the trade-off shows up in complexity:
* Node references turn into manual integer indices instead of plain Java object references.
* Adding, replacing, or moving subtrees across ~30 rewrite passes means constantly updating buffer offsets and handling gaps.
* We were already dealing with undocumented syntax quirks discovered every day. Managing manual memory offsets on top of that would have slowed us down without noticeably improving total transpile time.

With plain Java records on the heap:
* Adding a new AST node takes three steps: define a record, list it in `permits`, and implement `visit`.
* Rewrite passes swap or lift subtrees freely without offset math.
* Sealed interfaces and pattern matching give us compile-time safety on every pass.

In a large migration project, engineering bandwidth is the main bottleneck. Ordinary heap objects kept our attention on language rules instead of debugging buffer offsets.

---

## Why an Immutable AST? The Architecture of Tree Safety

A fundamental principle of our transpiler is that :h[**every AST node is strictly immutable**].

Once a `Statement.If` or `Statement.Assignment` is created by a parser or a rewrite pass, its properties, conditions, and child statement lists can never be mutated. If a pass needs to modify an `IF` statement, it must construct a new `Statement.If` node with the updated fields.

Why take on the discipline of immutability in an AST that undergoes dozens of transformation passes?

<div class="my-8 max-w-xl mx-auto space-y-2 font-sans">
  <div class="p-4 bg-white border border-zinc-200/90 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-zinc-700 bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">Input AST</span>
      <span class="text-[11px] font-mono text-zinc-400 uppercase tracking-wider">Starting Point</span>
    </div>
    <div class="text-sm font-semibold text-zinc-800">Initial Parsed Syntax Tree</div>
    <div class="text-xs text-zinc-500 mt-0.5">Raw output from parser; unmodified statement list.</div>
  </div>

  <div class="flex flex-col items-center">
    <div class="w-0.5 h-4 bg-zinc-300"></div>
    <div class="px-3 py-1 bg-white border border-indigo-200 rounded-full text-xs font-medium text-indigo-700 shadow-xs flex items-center gap-1.5 -my-1 z-10">
      <svg class="w-3.5 h-3.5 text-indigo-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Pass 1: MissingProgramCallRewriter</span>
    </div>
    <div class="w-0.5 h-4 bg-indigo-300"></div>
  </div>

  <div class="p-4 bg-white border border-indigo-200/80 rounded-xl shadow-xs relative">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">Intermediate AST</span>
      <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Deterministic Snapshot</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Clean Intermediate State</div>
    <div class="text-xs text-zinc-600 mt-0.5">Pure immutable state; ready for unit test inspection or pass verification.</div>
  </div>

  <div class="flex flex-col items-center">
    <div class="w-0.5 h-4 bg-indigo-300"></div>
    <div class="px-3 py-1 bg-white border border-purple-200 rounded-full text-xs font-medium text-purple-700 shadow-xs flex items-center gap-1.5 -my-1 z-10">
      <svg class="w-3.5 h-3.5 text-purple-500" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>
      <span>Pass 2: NonDimEquateRewriter</span>
    </div>
    <div class="w-0.5 h-4 bg-purple-300"></div>
  </div>

  <div class="p-4 bg-white border border-emerald-200/80 rounded-xl shadow-xs">
    <div class="flex items-center justify-between mb-1">
      <span class="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">Transformed AST</span>
      <span class="text-[11px] font-mono text-emerald-600 uppercase tracking-wider">Pass Output</span>
    </div>
    <div class="text-sm font-semibold text-zinc-900">Canonical Subtree Replacement</div>
    <div class="text-xs text-zinc-600 mt-0.5">New root produced with modified nodes; unmodified subtrees retain exact heap references.</div>
  </div>
</div>

### 1. Preventing Tree Corruption and Traversal Side Effects
In a mutable AST, passes modify nodes in place using setters. In single-threaded visitor pipelines, this introduces two classic failure modes:
* **Mutation during iteration:** When a rewrite pass needs to hoist, replace, or insert statements into a block, modifying a child list in place while the visitor iterates through it causes skipped elements, index-shifting bugs, or `ConcurrentModificationException`.
* **Corrupted trees on partial failure:** If a pass encounters an unexpected edge case and throws an exception halfway through rewriting a 500-line routine, the AST is left half-mutated, making error recovery or debugging impossible.

With immutable nodes, a pass never mutates existing structures. It transforms an input statement list into a fresh output list via stream mappings, keeping traversals side-effect free.

### 2. Deterministic Testing and Snapshotting
With immutable trees, every pass functions as a pure transformation:

```java
UnibasicProgram rewritten = pass.visit(program);
```

This makes testing straightforward. Unit tests construct an input AST, invoke the rewriter, and assert against the resulting AST. You can capture snapshots before and after any pass in the pipeline, allowing you to diff the tree at any stage to see exactly how a pass altered the program.

### 3. The Trade-Off: Higher Heap Allocation
Because our AST is immutable, each pass reconstructs the program with new statement lists and updated nodes rather than modifying existing objects in place. This naturally generates higher heap allocations and creates short-lived ephemeral objects across passes.

This allocation behavior is most visible in our recursive traversal interface:

```java
public interface RecursiveStatementRewriteVisitor extends StatementRewriteVisitor {

    default List<Statement> rewriteBody(List<Statement> body) {
        return body.stream().map(stmt -> stmt.accept(this)).toList();
    }

    @Override
    default Statement visit(Statement.If stmt) {
        return new Statement.If(
                stmt.condition(),
                rewriteBody(stmt.thenBody()),
                rewriteBody(stmt.elseBody())
        );
    }
}
```

Notice that `visit(Statement.If)` always builds a new `Statement.If` node and new body lists, even when nothing inside `thenBody` or `elseBody` changed in that pass.

A fair question comes up: why not skip allocation whenever a block stays unchanged? That means checking if any child node changed and returning the original `Statement.If` object when nothing did.

We measured this across all 17 SEMA passes running on all 14,000 production files. The result was clear: **skipping unchanged rewrites saved only about 150 MB of heap memory across the whole run**.

150 MB was not worth the extra code. Adding identity checks and dirty flags to every visitor would have bloated the code and invited subtle bugs.

Instead of guessing where memory went, we checked real heap profiles across full-repo runs. Those profiles showed that short-lived AST copies were not the real problem. The main heap hogs were long-lived objects: duplicate AST nodes copied across thousands of `$INCLUDE` headers, millions of duplicate strings, and raw source files held in memory.

Because our AST nodes are immutable, sharing identical nodes across programs is completely safe. That let us add an [EquateInterner](#1-ast-node-interning-across-files-equateinterner) to deduplicate shared nodes, along with the other memory fixes in [The Memory Reality: Optimizing Heap Usage at Enterprise Scale](#the-memory-reality-optimizing-heap-usage-at-enterprise-scale).

---

## SEMA vs. Fact Promotion: Two Domains, Two Purposes

Our pipeline runs two separate rewrite suites: **SEMA** (17 passes) and **Fact Promotion** (16 passes). Why split them instead of running one big rewrite stage?

Because they work in two completely different worlds.

<div class="my-8 rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-5 md:p-6 font-sans shadow-xs">
  <div class="grid grid-cols-1 lg:grid-cols-11 gap-4 items-center">
    <div class="lg:col-span-5 p-5 rounded-xl border border-indigo-200 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-3">
        <span class="text-xs font-mono font-bold uppercase tracking-wider text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">source.ast</span>
        <span class="text-xs font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800">17 SEMA Passes</span>
      </div>
      <div class="text-[16px] font-bold text-zinc-900 mb-1">Source Language Domain</div>
      <div class="text-xs text-zinc-500 mb-4 font-sans">Understands UniBasic semantics; zero Java references.</div>
      <div class="space-y-1.5 font-mono text-xs text-zinc-700 bg-zinc-50 p-3 rounded-lg border border-zinc-200/70">
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
          <span>Missing Call Rewriting</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
          <span>Equate Substitution</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
          <span>DIM Access Normalization</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
          <span>COMMON Memory Mapping</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
          <span>Static Type Stamping</span>
        </div>
      </div>
    </div>
    <div class="lg:col-span-1 flex flex-col items-center justify-center my-2 lg:my-0">
      <div class="w-9 h-9 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shadow-xs">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
      </div>
      <span class="text-[10px] font-mono font-bold uppercase text-purple-700 mt-1">Transform</span>
    </div>
    <div class="lg:col-span-5 p-5 rounded-xl border border-emerald-200 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-3">
        <span class="text-xs font-mono font-bold uppercase tracking-wider text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">target.ast</span>
        <span class="text-xs font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">16 Fact Passes</span>
      </div>
      <div class="text-[16px] font-bold text-zinc-900 mb-1">Target Language Domain</div>
      <div class="text-xs text-zinc-500 mb-4 font-sans">Understands Java 17 &amp; JVM rules; zero legacy concepts.</div>
      <div class="space-y-1.5 font-mono text-xs text-zinc-700 bg-zinc-50 p-3 rounded-lg border border-zinc-200/70">
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span>Scope Reconstruction</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span>Instance Field Promotion</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span>64 KB Method Splitting</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span>Truthiness Wrapping</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span>Method Name Clash Fixes</span>
        </div>
      </div>
    </div>
  </div>
</div>

### The Purpose of SEMA (Source AST Domain)
SEMA lives strictly in `com.unibasictojava.transpiler.source.ast.*`. Its mission is to **make sense of the legacy source code before translation**.

SEMA understands UniBasic's quirks:
* **Missing Program Call Rewriting:** Detects external subroutine calls across files and normalizes uncataloged or missing calls with safe fallback invocations.
* **Equate Inlining:** Inlines constants declared via `EQUATE` into canonical literal values.
* **Dimensioned Array Aliasing:** Rewrites equate aliases to array elements (such as `EQUATE FIRST.SCORE TO SCORES(1)`) into array indexing through generated constants (such as `scores[FIRST_SCORE - 1]`), preserving constant definitions and readability rather than hardcoding numeric indices.
* **Shared Memory Mapping:** Rewrites reads and writes to global `COMMON` blocks into calls against a session runtime library.
* **Type Binding:** Binds explicit types (such as dimensioned arrays and execution outputs) into per-program symbol tables and stamps them onto identifier nodes.

SEMA knows *everything* about UniBasic and *zero* about Java. It has no concept of Java classes, bytecode limits, visibility modifiers, or `var` declarations.

### The Purpose of Fact Promotion (Target AST Domain)
Fact Promotion lives strictly in `com.unibasictojava.transpiler.target.ast.*`. Its job is to **shape the translated Java AST so it satisfies `javac` and JVM runtime rules**.

Right after the Transformer converts the Source AST into a raw Java AST, that code will not compile yet. Fact Promotion fixes the Java-side gaps:
* **Scope Hoisting:** UniBasic has no block scope; a variable assigned inside an `IF` block stays visible for the rest of the routine. Fact Promotion lifts variable declarations so the Java compiles cleanly.
* **Instance Field Promotion:** Variables shared across internal `GOSUB` labels must move from local variables into class-level instance fields.
* **Bytecode Limit Splitting (`LongClassSplitter`):** The JVM enforces a hard 65,535-byte bytecode limit per method. Huge legacy subroutines with thousands of lines are split into chained private helper methods.
* **Method Collision Renaming:** In UniBasic, a label can share the exact same name as the program itself. In Java, that clashes with the generated entry method, so Fact Promotion renames the internal method.
* **Parameter Mutation Rewriting:** Converts parameter assignments (`param = value`) into `param.set(value)` so changes inside a subroutine stay visible to the calling program in Java.

Fact Promotion knows *everything* about Java and the JVM, and *zero* about UniBasic syntax.

### Strict Domain Isolation
Keeping these two pipelines separate keeps the codebase clean. If someone needs to change how `COMMON` variables resolve, they work in a SEMA pass without touching Java bytecode rules. If they need to fix how `var` declarations hoist around `try-catch` blocks, they work purely inside Fact Promotion.

---

## The 5 Design Principles of the Rewrite Engine

To keep ~33 rewrite passes easy to follow and compose, both SEMA and Fact Promotion follow five clear rules:

### 1. Multi-Pass Composition
Instead of jamming everything into one 5,000-line traversal, each fix lives in its own focused pass. Seventeen small passes run in order during SEMA, and sixteen run in order during Fact Promotion. Each pass takes an AST, makes one clear change, and passes the updated tree along.

### 2. Context Preservation via Explicit Registries
Some passes need whole-program context. Rather than using global mutable state or thread-local variables, dedicated collectors gather that context upfront and pass it in explicitly:
* **Symbol & type collector (`TypeBindingCollector`):** Scans files to build symbol tables and track non-default types across subroutine calls.
* **Shared memory dictionary (`CommonRegistryBuilder`):** Maps named and unnamed `COMMON` blocks into slot registries.
* **Dimensioned array dictionary (`DimRegistryBuilder`):** Records array names and equate aliases across each program.
These immutable registries are passed directly to the constructors of the passes that need them.

### 3. External Visitors (`StatementRewriteVisitor`)
AST records use the double-dispatch visitor pattern:
```java
public interface StatementRewriteVisitor {
    default Statement visit(Statement.If statement) { return statement; }
    default Statement visit(Statement.For statement) { return statement; }
    // ...
}
```
This separates AST data from traversal code. We can add twenty new rewrite passes without editing a single line of `Statement.java`.

### 4. Micro-Rewriters
Each pass is a small rewriter, usually 50 to 150 lines of code, with one clear job. If a bug turns up in trailing `return` statements, we open `TrailingReturnRewriter.java` (about 40 lines), check its unit test, and fix it without touching variable hoisting or equate inlining.

### 5. Selective Traversal with Default Passthrough
Writing a full tree walk inside every pass would create huge boilerplate. We avoid that with two cooperating interfaces:
* `StatementRewriteVisitor`: Returns every statement unchanged by default (`return statement;`). Each pass overrides *only* the node types it cares about.
* `RecursiveStatementRewriteVisitor`: Walks nested block bodies (`thenBody`, `elseBody`, loop bodies) automatically and rebuilds the enclosing nodes.

A pass that only changes assignments simply implements `RecursiveStatementRewriteVisitor` and overrides `visit(Statement.Assignment)`. Recursion into nested blocks happens automatically without repeating traversal code.

---

## SEMA in Action: Whole-Program Analysis and Type Binding

To see SEMA at work, look at one of the most important jobs in the pipeline: **Type Binding and Type Propagation**.

Java checks types at compile time, so every variable, parameter, and method call must have an exact type. UniBasic has no type declarations, and variables switch freely between strings and numbers.

Our runtime handles plain variables with a wrapper class (`UnibasicValue`) that mimics UniBasic's string-number behavior, but some constructs need exact Java types:
* **Dimensioned Arrays:** A `DIM` array maps to `UnibasicValue[]`, not a single `UnibasicValue`.
* **Command Results:** The output of an `EXECUTE CAPTURING` clause uses its own result type.

If a generated Java method expects an array (`UnibasicValue[]`) and a calling program passes a single `UnibasicValue`, `javac` fails the build. The transpiler cannot guess, so it stamps exact types onto identifiers ahead of time.

### Why SEMA Analyzes All Programs Together
Most transpilation stages, such as lexing and parsing, process individual files in isolation. However, **SEMA is the stage where all 14,000 programs must be analyzed together as a whole-program compilation unit**.

Why can a program not be semantically analyzed in isolation? Because UniBasic programs constantly invoke external subroutines located in other files across the repository (`CALL SUBR(A, B, C)`). 

To ensure clean Java compilation across the entire system, SEMA must resolve whole-program type information: flowing type facts across subroutine call boundaries until every call site and target subroutine agree on variable types.

### Construct-Driven Type Binding and the Per-Program Symbol Table
In our transpiler, type binding starts mechanically. While general variables lack declarations, certain UniBasic constructs explicitly introduce non-default types:
* A `SUBROUTINE GREET(MAT RATE.TABLE)` header introduces `RATE.TABLE` as an array parameter (`UnibasicType.DIM_ARRAY_1D`).
* A `DIM RATE.TABLE(10)` statement introduces a one-dimensional array (`UnibasicType.DIM_ARRAY_1D`).
* A `DIM MATRIX(10, 5)` statement introduces a two-dimensional array (`UnibasicType.DIM_ARRAY_2D`).
* An `EXECUTE cmd CAPTURING out` statement introduces an execution result (`UnibasicType.EXECUTE_RESULT`).

To record this, our SEMA pass runs `TypeBindingCollector`, an external visitor that walks each program's AST and constructs a dedicated, per-program `SymbolTable`:

```java
public final class SymbolTable {

    private final Map<String, UnibasicType> table = new HashMap<>();

    public void add(String name, UnibasicType type) {
        table.put(name, type);
    }

    public Optional<UnibasicType> typeOf(String name) {
        return Optional.ofNullable(table.get(name));
    }

    public UnibasicType typeOrDefault(String name) {
        return table.getOrDefault(name, UnibasicType.VALUE);
    }
}
```

Notice the design of `SymbolTable`: only non-default types are recorded. Absence from the table implicitly signifies `UnibasicType.VALUE` (which downstream transformers map to `UnibasicValue`).

`TypeBindingCollector` inspects statement constructs to populate this table:

```java
public final class TypeBindingCollector implements StatementVisitor {

    private final SymbolTable symbolTable = new SymbolTable();

    @Override
    public void visit(Statement.Subroutine statement) {
        statement.parameters().stream()
                .filter(Statement.Subroutine.Parameter::isArray)
                .forEach(parameter -> symbolTable.add(parameter.name(), UnibasicType.DIM_ARRAY_1D));
    }

    @Override
    public void visit(Statement.Dim.OneDimensional statement) {
        symbolTable.add(statement.name(), UnibasicType.DIM_ARRAY_1D);
    }
}
```

Because each program has its own independent scope and variables, the transpiler never uses a monolithic global symbol table. Instead, it maintains one isolated `SymbolTable` per program, aggregated inside a `SymbolTableGroup`:

```java
public final class SymbolTableGroup {

    private final Map<String, SymbolTable> tablesByProgramName;

    public Optional<SymbolTable> tableForProgram(String programName) {
        return Optional.ofNullable(tablesByProgramName.get(programName));
    }
}
```

When `TypeBindingCollector.bindAll(programs)` processes the repository, it produces a `SymbolTableGroup` mapping each cataloged program name to its dedicated `SymbolTable`. This ensures variables in one program never collide with identical names in another, while providing downstream whole-program analysis passes a clean registry to look up and update tables across call boundaries.

### Cross-Program Type Propagation in Simple English
Local type binding within a single file is only the first step. In real-world code, a variable's type is frequently determined by how it is used inside another subroutine in a completely different file.

Consider this classic pattern:

```basic
* File: GREET
SUBROUTINE GREET(MAT RATE.TABLE)
    * ...
END

* File: PROCESS
SUBROUTINE PROCESS(ITEMS)
    CALL GREET(ITEMS)
END
```

In `GREET`, the `MAT` keyword in the subroutine declaration explicitly designates `RATE.TABLE` as a dimensioned array (`UnibasicType.DIM_ARRAY_1D`). `TypeBindingCollector` records this in `GREET`'s symbol table.

However, inside `PROCESS`, the variable `ITEMS` has no `MAT` or `DIM` declaration. If `PROCESS` were analyzed in isolation, `ITEMS` would remain unbound and default to a generic `UnibasicValue`. When emitted to Java, `PROCESS` would attempt to pass a `UnibasicValue` into `GREET`'s method signature expecting `UnibasicValue[]`, causing `javac` to fail with a compilation error.

To resolve this, SEMA runs **cross-program type propagation**:
1. The transpiler scans all subroutine call sites across the entire repository.
2. When it encounters `CALL GREET(ITEMS)`, it looks up `GREET` in the whole-program subroutine registry.
3. It discovers that the first parameter of `GREET` is bound as `DIM_ARRAY_1D` due to `MAT RATE.TABLE`.
4. It propagates that type backward into `PROCESS`'s symbol table, recording `ITEMS` as `DIM_ARRAY_1D`.

Because programs can call other subroutines across deep call chains, this propagation runs iteratively across all programs in a **fixpoint loop**: each iteration propagates newly discovered types across call sites until a full pass across all 14,000 files yields zero new type discoveries.

Once the symbol tables settle, a final stamping pass (`TypeStampingRewriter`) walks every AST and attaches the resolved `UnibasicType` onto each identifier node (`Expression.Identifier`). Downstream transformers and emitters can then generate exact Java types and method signatures without guessing.

Before crossing from SEMA over to Fact Promotion, however, analyzing all 14,000 programs in memory at once brings a practical bottleneck that hits both multi-pass stages: **JVM heap pressure**.

---

## The Memory Reality: Optimizing Heap Usage at Enterprise Scale

Analyzing all 14,000 programs together in SEMA means holding thousands of parsed ASTs, per-program symbol tables, and call registries in RAM at the same time during iterative type propagation.

Without active memory management, an immutable AST pipeline running on the whole repository at once can hit `OutOfMemoryError`. While modern generational garbage collectors clean up short-lived rewrite copies in the young generation, long-lived duplicated data still piles up in tenured space.

To keep heap usage predictable during full-repository SEMA runs, we added three specific memory optimizations:

### 1. AST Node Interning Across Files (`EquateInterner`)
In UniBasic, programs pull in `$INCLUDE` headers full of constants and aliases declared with `EQU` or `EQUATE`:

<div class="my-6 space-y-3 font-sans">
  <div class="p-4 rounded-xl border border-indigo-200/80 bg-gradient-to-br from-indigo-50/50 via-white to-white shadow-xs">
    <div class="flex items-center justify-between mb-2">
      <span class="text-xs font-mono font-bold uppercase tracking-wider text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded border border-indigo-200">Shared Header File</span>
      <span class="text-xs font-mono text-zinc-500 font-semibold">INC.BP/APP.CONSTANTS</span>
    </div>
    <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs leading-relaxed overflow-x-auto">
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">TRUE</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">1</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">FALSE</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">0</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">STATUS.ACTIVE</span> <span class="text-purple-400">TO</span> <span class="text-amber-300">"A"</span></div>
      <div><span class="text-purple-400 font-semibold">EQUATE</span> <span class="text-sky-300">MAX.RECORDS</span> <span class="text-purple-400">TO</span> <span class="text-emerald-400">500</span></div>
    </div>
  </div>
  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
    <div class="p-4 rounded-xl border border-blue-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-100">Program A</span>
        <span class="text-xs font-mono text-zinc-500">PROGRAM.A</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INC.BP</span> <span class="text-emerald-300">APP.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines all 4 equates into Program A AST</div>
      </div>
    </div>
    <div class="p-4 rounded-xl border border-teal-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded border border-teal-100">Program B</span>
        <span class="text-xs font-mono text-zinc-500">PROGRAM.B</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INC.BP</span> <span class="text-emerald-300">APP.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines identical 4 equates into Program B AST</div>
      </div>
    </div>
  </div>
</div>

Without interning, every single program that parses this shared include file allocates its own separate copies of those `Statement.Equate` nodes. When 5,000 programs inline a header defining 100 equates, parsing them naively produces 500,000 individual `Statement.Equate` record instances. Multiplied across dozens of shared includes, this floods the heap with millions of duplicate AST nodes holding identical identifiers and literal values.

Because our AST nodes are immutable, sharing instances across different program trees is completely safe. We added `EquateInterner` to deduplicate these nodes:

```java
public final class EquateInterner {

    public static final EquateInterner INSTANCE = new EquateInterner();
    private final Map<Statement.Equate, Statement.Equate> equates = new HashMap<>();

    public Statement.Equate intern(Statement.Equate equate) {
        return equates.computeIfAbsent(equate, canonical -> canonical);
    }
}
```

Because Java records give us value-based `equals()` and `hashCode()` out of the box, `equates.computeIfAbsent()` checks whether an identical equate node already exists. If it does, it returns the shared instance so the duplicate copy can be collected right away. Across the repository, this collapsed millions of duplicate equate nodes into a small shared set.

### 2. JVM String Deduplication via Gradle Configuration
In business applications like this, variable names, attribute tags, and string literals repeat across thousands of files.

Calling `String.intern()` manually on every parser token adds clutter and risks filling up the native JVM string table. Instead, we turned on JVM-level string deduplication directly in our Gradle build configuration:

```groovy
application {
    mainClass = 'com.unibasictojava.transpiler.shell.TranspilerCli'
    applicationName = 'transpiler'
    // String deduplication lets G1 share the underlying character arrays of equal strings:
    // inlined includes repeat the same names and literals across every program.
    applicationDefaultJvmArgs = [
        '-XX:MaxRAMPercentage=75',
        '-XX:+UseStringDeduplication'
    ]
}
```

When running on the JVM with G1 garbage collection, `-XX:+UseStringDeduplication` works in the background during GC pauses. It spots separate `String` objects with identical characters and points their internal `byte[]` arrays to a single shared copy. This trims megabytes of duplicate text across long transpilation runs without manual string-interning code in the parser.

### 3. Releasing Memory Early via Single-Pass Consumption (`TranspileableSources`)
Batch pipelines often hold onto raw input data long after it is actually needed.

When discovery scans 14,000 files and inlines their `$INCLUDE` files, keeping all of those expanded source strings in a list would pin hundreds of megabytes of raw text across the entire run, leaving less room for downstream AST passes.

To avoid that, our `TranspileableSources` class implements a single-pass `Iterator` that drops each file's text as soon as it hands it out:

```java
public final class TranspileableSources implements Iterator<SourceFile> {

    private final Map<Path, String> remaining;

    @Override
    public boolean hasNext() {
        return !remaining.isEmpty();
    }

    @Override
    public SourceFile next() {
        Iterator<Map.Entry<Path, String>> files = remaining.entrySet().iterator();
        Map.Entry<Path, String> next = files.next();
        files.remove(); // Detach to make inlined source text eligible for GC immediately
        return new SourceFile(next.getKey(), next.getValue());
    }
}
```

By calling `files.remove()` inside `next()`, the reference to each file's raw source string drops the moment that file enters the parser. Once parsing finishes and builds the initial AST, GC can reclaim the raw text right away instead of holding it until the entire run ends.

With SEMA's Source AST enriched and repository heap usage kept under control, the Transformer converts those nodes into Java AST records, where the second half of our rewrite engine takes over.

---

## Fact Promotion in Action: Parameter Mutation Rewriting

Now let us look at the other side of the bridge: Fact Promotion on the Target AST.

In UniBasic, subroutines do not return values through a return statement. Instead, they pass results back by modifying their input parameters. Because UniBasic parameters are passed by reference, the calling program and the target subroutine share the exact same variable:

```basic
* Calling program
CUSTOMER = ""
CALL LOAD.CUSTOMER(CUSTOMER)
* CUSTOMER now holds the loaded record!
```

```basic
SUBROUTINE LOAD.CUSTOMER(CUSTOMER.RECORD)
    * ... fetch record from database ...
    CUSTOMER.RECORD = READ.RESULT
RETURN
```

In Java, method arguments are always passed by value. When an object is passed to a method, Java copies the reference into a local parameter variable.

If the transpiler naively translates `CUSTOMER.RECORD = READ.RESULT` into a direct Java assignment:

```java
// Transformed subroutine method
public void loadCustomer(UnibasicValue customerRecord) {
    customerRecord = readResult; // Only reassigns the local parameter variable!
}
```

The calling code never observes the mutation:

```java
// Calling code
var customer = UnibasicValue.empty();
LoadCustomer.newInstance().loadCustomer(customer);

// customer is STILL empty!
```

Assigning `customerRecord = readResult` only changes where the local variable `customerRecord` points inside `loadCustomer`. The original `customer` variable in the calling code continues pointing to the empty object. The newly loaded record is lost the moment the method returns.

To preserve UniBasic's pass-by-reference behavior in Java, the subroutine must not reassign the parameter reference. Instead, it must mutate the shared container object in place:

```java
customerRecord.set(readResult);
```

Because both `customer` in the calling method and `customerRecord` inside `loadCustomer` point to the exact same `UnibasicValue` instance on the heap, calling `.set()` updates the data inside that shared container. When `loadCustomer` returns, inspecting `customer` reveals the updated record.

### Representing Assignments in the Target AST: `Statement.Assignment`

In our Target AST, variable assignments are modeled as immutable records:

```java
public sealed interface Statement {
    record Assignment(Expression target, Expression value) implements Statement {
        // target is the LHS expression (such as an identifier)
        // value is the RHS expression evaluated for assignment
    }
}
```

When statement transformers process UniBasic source statements, every construct that writes to a variable (such as direct assignments, `READ` statements, `OPEN`, `INPUT`, or `REMOVE`) produces a standard `Statement.Assignment(target, value)` node.

Statement transformers do not need to track whether the assignment target happens to be a subroutine parameter. Instead, Fact Promotion isolates this target-language concern into a single, dedicated pass: `ParameterAssignmentRewriter`.

### The Rewriter: `ParameterAssignmentRewriter`

`ParameterAssignmentRewriter` implements `StatementRewriteVisitor`. It inspects the public method signature of the generated class to identify all parameters of type `JavaType.UNIBASIC_VALUE`, then walks the method body to intercept every `Statement.Assignment`:

```java
public class ParameterAssignmentRewriter implements StatementRewriteVisitor {

    private Set<String> valueParameterNames = Set.of();

    public Statement.Class rewrite(Statement.Class classStatement) {
        this.valueParameterNames = classStatement.publicMethodParameterNamesOfType(JavaType.UNIBASIC_VALUE);

        List<Statement.Method> rewrittenMethods = new ArrayList<>();
        for (Statement.Method method : classStatement.methods()) {
            rewrittenMethods.add(this.rewriteMethod(method));
        }
        return Statement.Class.withFields(
                classStatement.packageName(),
                classStatement.className(),
                classStatement.fieldDeclarations(),
                rewrittenMethods
        );
    }

    private Statement.Method rewriteMethod(Statement.Method method) {
        return new Statement.Method(
                method.methodName(),
                method.parameters(),
                this.rewriteAll(method.body()),
                method.visibility()
        );
    }

    @Override
    public Statement visit(Statement.Assignment statement) {
        if (statement.target() instanceof Expression.Identifier target 
                && valueParameterNames.contains(target.name())) {
            return new Statement.Call.Instance(UnibasicValueCalls.set(target, statement.value()));
        }
        return statement;
    }
}
```

In `visit(Statement.Assignment statement)`:
1. It checks whether `statement.target()` is an `Expression.Identifier` whose name matches a known subroutine parameter in `valueParameterNames`.
2. If it matches, the direct assignment is rewritten into an instance method call (`Statement.Call.Instance`) using `UnibasicValueCalls.set(target, statement.value())`.
3. If it does not match (for example, an assignment to a local variable or a private helper variable), the assignment is returned unchanged.

### Transforming Assignments with `UnibasicValueCalls.set`

The runtime call factory `UnibasicValueCalls` constructs the instance method call:

```java
public static Expression.InstanceCall set(Expression target, Expression value) {
    return Expression.InstanceCall.onObject(target, "set", List.of(value), JavaType.VOID);
}
```

Notice what this helper produces:
* It generates an `Expression.InstanceCall` targeting the `target` expression.
* It specifies the method name `"set"`.
* It passes `value` as the single method argument.
* It sets the return type to `JavaType.VOID`.

When wrapped in `new Statement.Call.Instance(...)`, this replaces the raw assignment statement:

```java
customerRecord = readResult;
```

with an explicit invocation of `set` on the target object:

```java
customerRecord.set(readResult);
```

<div class="my-8 max-w-2xl mx-auto font-sans">
  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
    <div class="p-4 rounded-xl border border-rose-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-100">Before Rewriting</span>
        <span class="text-xs font-mono text-zinc-500">Statement.Assignment</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div class="text-zinc-500 text-[11px] mb-1">// Rebinds local variable only</div>
        <div><span class="text-rose-400">customerRecord</span> = readResult;</div>
        <div class="text-rose-300 text-[11px] mt-2 font-sans font-medium">Fails pass-by-reference: calling code sees no change</div>
      </div>
    </div>
    <div class="p-4 rounded-xl border border-emerald-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">After Rewriting</span>
        <span class="text-xs font-mono text-zinc-500">Statement.Call.Instance</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div class="text-zinc-500 text-[11px] mb-1">// Mutates shared heap container</div>
        <div><span class="text-emerald-400">customerRecord</span>.<span class="text-sky-300 font-semibold">set</span>(readResult);</div>
        <div class="text-emerald-300 text-[11px] mt-2 font-sans font-medium">Preserves pass-by-reference: calling code observes update</div>
      </div>
    </div>
  </div>
</div>

### Why Fact Promotion Is the Natural Place for Parameter Rewriting

Doing this in Fact Promotion instead of during the initial translation gives us three practical wins:
* **Clean Separation:** The parser and statement transformers focus on translating individual UniBasic operations into Java statements. They do not need to track method signatures or parameter lists.
* **One Place for Every Write Operation:** UniBasic mutates variables via assignments, database `READ`s, file `OPEN`s, terminal `INPUT`s, and `REMOVE`s. Because all of them become standard `Statement.Assignment` nodes first, `ParameterAssignmentRewriter` catches every write in one visitor method.
* **Clear Mental Models:** SEMA handles UniBasic semantics, while Fact Promotion enforces JVM rules. Turning variable reassignment into `.set(...)` is strictly a Java requirement, so Fact Promotion is where it belongs.

---

## Summary of the Multi-Pass Pipeline

Splitting the transpiler into two separate rewrite pipelines on immutable trees gave us four key wins:
* **Clean Domain Separation:** SEMA fixes source semantics without knowing Java; Fact Promotion enforces Java and JVM rules without knowing UniBasic.
* **Easy Testing:** Every pass is a pure, isolated step mapping an immutable AST to a new immutable AST.
* **Faster Development:** Heap-allocated Java records let our team support newly spotted syntax variations in minutes, without wrestling with flat buffer indices.
* **Dumb Emitters:** Because SEMA and Fact Promotion resolve equates, types, parameter mutations, and field promotion ahead of time, the emitter stays completely dumb and acts as a simple syntax printer.

---

## What Comes Next?

While statement rewriting and scope hoisting handle regular procedural code, legacy files hide a much tougher control-flow headache: **raw `GOTO`s**.

In the next article, **[Inside a Transpiler (Part 3): Handling the Unhandleable: Eliminating GOTOs](/en/blog/inside_a_transpiler_eliminating_gotos/)**, we dive into the 14-pass `GotoAnalyser` that turns arbitrary label jumps into structured loops, `continue`s, `break`s, and small state machines without touching bytecode.
