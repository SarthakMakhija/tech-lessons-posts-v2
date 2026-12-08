---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 2): Multi-Pass AST Rewriting: SEMA and Fact Promotion"
description: "How multi-pass immutable AST rewriting in Java bridges legacy procedural semantics and JVM constraints across SEMA and Fact Promotion."
pubDate: "2026-11-24"
weight: 2
tags: ["Compiler", "Transpiler", "AST", "Architecture", "Java", "JVM", "Legacy Modernization"]
draft: false
caption: "Inside a Transpiler (Part 2): Multi-Pass AST Rewriting: SEMA and Fact Promotion"
---

In [Part 1: Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/), we went through the seven-stage transpilation pipeline that converts legacy UniBasic code into clean Java 17. We saw that turning a tricky, dynamically typed procedural language into statically typed object-oriented code takes far more than parsing and string templates.

The real brains of the transpiler live in its **multi-pass AST rewriting engine**.

A parser's only job is recognizing statement syntax (from patterns we mapped out without any formal UniBasic grammar) and building an initial syntax tree. It only sees the single file in front of it: it does not know whether a subroutine in another file expects three arguments or five, whether a variable name is an alias for a dimensioned array, or whether a variable assigned inside an `IF` block must stay visible after the `END`.

At the same time, under our **Dumb Emitters** rule, the emitter should never figure out types or scopes on the fly. If the emitter has to decide whether to declare a variable, fix a method name clash, or wrap an expression in a type conversion, the code turns into spaghetti fast.

All of that cleanup happens across two separate multi-pass rewrite pipelines (counts reflect the transpiler at the time of writing this series):
1. **Semantic Analysis (SEMA)** on the **Source AST** (running 34 ordered passes: 20 non-GOTO passes and 14 `GOTO` passes).
2. **Fact Promotion** on the **Target AST** (running 16 ordered passes).

In this article, we look at how AST nodes are modeled in Java, how SEMA and Fact Promotion stay strictly separate, and walk through concrete rewrite passes in both stages.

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
1. **Complete Compile-Time Checks:** With a `sealed interface`, `javac` tracks every allowed AST variant. When we add a new node to `Expression`, exhaustive pattern matching (`switch`) refuses to compile until the new case is handled, while adding a new `Statement` forces it to implement `accept(...)` for both visitors.
2. **Clean Visitor Separation:** AST records hold zero logic. They store tree data and dispatch to external visitors through two `accept()` methods: `void accept(StatementVisitor)` for read-only scans (like collecting types or building symbol tables) and `Statement accept(StatementRewriteVisitor)` for rewrite passes that return updated trees.

**Containing Pattern Matching:** Pattern matching over AST records breaks encapsulation because it exposes concrete node types and fields outside the AST. To limit that coupling, SEMA and Fact Promotion passes do not use pattern matching; they rely on `StatementVisitor` and `StatementRewriteVisitor`. Pattern matching cannot be avoided everywhere, so we contain it as much as possible inside dedicated transformers and emitters (such as `ExpressionTransformer`, `AssignmentTransformer`, and `ExpressionEmitter`) that directly inspect concrete node variants.

Every AST node in this pipeline is also heap-allocated and strictly immutable, so passes return updated trees without mutating inputs in place. The reasoning behind heap allocation, an immutable AST, and keeping memory predictable across 14,000 files is covered here: [Part 7: Scaling Heap-Allocated Immutable ASTs Across 14,000 Files](/en/blog/inside_a_transpiler_enterprise_scale/#solution-6-scaling-heap-allocated-immutable-asts-across-14000-files).

---

## SEMA vs. Fact Promotion: Two Domains, Two Purposes

Our pipeline runs two separate rewrite suites: **SEMA** (34 passes: 20 non-GOTO and 14 `GOTO`) and **Fact Promotion** (16 passes). Why split them instead of running one big rewrite stage?

Because they work in two completely different worlds.

<div class="my-8 rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-5 md:p-6 font-sans shadow-xs">
  <div class="grid grid-cols-1 lg:grid-cols-11 gap-4 items-center">
    <div class="lg:col-span-5 p-5 rounded-xl border border-indigo-200 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-3">
        <span class="text-xs font-mono font-bold uppercase tracking-wider text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">source.ast</span>
        <span class="text-xs font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800">34 SEMA Passes</span>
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
* **Missing Program Call Rewriting:** Drops `CALL` statements to missing external programs and leaves a placeholder recording why each program was missing.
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

To keep 50 passes easy to follow and compose, both SEMA and Fact Promotion follow five clear rules:

### 1. Multi-Pass Composition
Instead of jamming everything into one 5,000-line traversal, each fix lives in its own focused pass. Thirty-four small passes run in order during SEMA (20 non-GOTO and 14 `GOTO`), and sixteen run in order during Fact Promotion. **Each pass takes an AST, makes one clear change, and passes the updated tree along.**

### 2. Context Preservation via Explicit Registries
Some passes need whole-program context. Rather than using global mutable state or thread-local variables, read-only collector visitors (`StatementVisitor` and `RecursiveStatementVisitor`) walk the AST upfront to gather that context and pass it in explicitly:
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
Our `Statement` hierarchy has dozens of variants, and many of them hold nested statement lists (`If`, `For`, `Loop`, `BeginCase`, `LabelBody`, `Transaction`, and file I/O blocks like `Read`'s `THEN`, `ELSE`, and `LOCKED` bodies). Repeating recursive tree-walk code inside every pass would bloat all 50 rewriters with hundreds of lines of traversal boilerplate.

Instead, two cooperating interfaces separate **how to walk the tree** from **what to change**:
* **`StatementRewriteVisitor`** returns every statement unchanged by default (`return statement;`).
* **`RecursiveStatementRewriteVisitor`** extends it once for the whole codebase and overrides every container statement to walk its child bodies and rebuild the node:

```java
public interface RecursiveStatementRewriteVisitor extends StatementRewriteVisitor {

    default List<Statement> rewriteBody(List<Statement> body) {
        return body.stream().map(statementInBody -> statementInBody.accept(this)).toList();
    }

    @Override
    default Statement visit(Statement.If statement) {
        return new Statement.If(
                statement.condition(),
                rewriteBody(statement.thenBody()),
                rewriteBody(statement.elseBody()),
                statement.chainedElseIf()
        );
    }

    // Same pattern for For, Loop, BeginCase, LabelBody, Read, Transaction, Subroutine...
}
```

With recursion written once in `RecursiveStatementRewriteVisitor`, a pass like `IfExpressionToStatementRewriter` (coming up next) only overrides `visit(Statement.Assignment)`. Statements buried inside loops, `CASE` clauses, or `READ` blocks still get visited and rebuilt automatically, while passes that only examine top-level declarations (`Subroutine`) implement `StatementRewriteVisitor` directly without walking nested bodies at all.

---

## SEMA in Action: Turning `IF` Expressions into Statements (`IfExpressionToStatementRewriter`)

To see how parsing, AST visitors, and pass ordering work together in SEMA, look at one deceptively simple UniBasic quirk: **`IF` has two different roles in the same language**.

Most of the time, `IF` starts a statement:

```basic
IF STATUS = "A" THEN
    TOTAL = TOTAL + 1
END ELSE
    TOTAL = 0
END
```

Here, statement dispatch sees `IF` at the start of a statement and parses a `Statement.If`.

In UniBasic, however, `IF` can also appear on the right-hand side of an assignment as an **expression**, returning one of two values much like Java's ternary operator (`condition ? a : b`):

```basic
DISCOUNT = IF CUSTOMER.TYPE = "VIP" THEN 0.20 ELSE 0.05
```

Developers can even nest `IF` expressions inside another `IF` expression branch:

```basic
TIER = IF BALANCE > 10000 THEN "GOLD" ELSE IF BALANCE > 1000 THEN "SILVER" ELSE "STANDARD"
```

Java has no block `IF` expression syntax on the right-hand side of `=`, and later transpiler passes expect control-flow branches to be statements, not buried inside an assignment's value expression.

### How the Pratt Parser Produces `Expression.IfThenElse`

Remember the parser's contract: recognize syntax cleanly without forcing downstream Java rules during parsing.

Our Pratt expression parser ([covered in Part 1](/en/blog/inside_a_transpiler_architecture/#3-pratt-parsing-for-expressions)) dispatches leading tokens via `ParseletRegistry`, where `TokenType.If` is registered as a prefix parselet right alongside identifiers, literals, and unary operators:

```java
// From ParseletRegistry.java
prefixParselets.put(TokenType.If, new IfExpressionParselet(cursor));
```

When `ExpressionParser` hits `IF` at the start of an expression, it dispatches directly to `IfExpressionParselet`:

```java
public class IfExpressionParselet extends Parser implements PrefixParselet {

    public IfExpressionParselet(TokenCursor cursor) {
        super(cursor);
    }

    @Override
    public Expression parse(Token token, ExpressionParser expressionParser) {
        Expression condition = expressionParser.parse();
        this.expect(TokenType.Then);
        Expression thenValue = expressionParser.parse();
        this.expect(TokenType.Else);
        Expression elseValue = expressionParser.parse();
        return new Expression.IfThenElse(condition, thenValue, elseValue);
    }
}
```

Notice how cleanly Pratt parsing handles both boundaries and nesting here:
* Calling `expressionParser.parse()` reads the `condition` and stops automatically at `THEN`, because `THEN` has no infix parselet (`Precedence.None`).
* It reads `thenValue` and stops automatically at `ELSE` for the same reason.
* If `thenValue` or `elseValue` begins with another `IF`, `expressionParser.parse()` invokes `IfExpressionParselet` recursively, building nested `Expression.IfThenElse` nodes with zero special-case loops.

The parser therefore hands SEMA a pure syntactic tree: a `Statement.Assignment(target, Expression.IfThenElse(condition, thenValue, elseValue))`.

### Why `IfExpressionToStatementRewriter` Normalizes It Early

Instead of teaching `DimAccessRewriter`, `CommonAccessRewriter`, `BlockAssignmentHoistRewriter`, `ParameterAssignmentRewriter`, and `ExpressionTransformer` how to unpack `Expression.IfThenElse`, SEMA eliminates it up front in a single pass (`IfExpressionToStatementRewriter`):

```java
public final class IfExpressionToStatementRewriter implements RecursiveStatementRewriteVisitor {

    public UnibasicProgram visit(UnibasicProgram program) {
        List<Statement> rewritten = program.statements().stream()
                .map(statement -> statement.accept(this))
                .toList();
        return UnibasicProgram.copyFrom(program, rewritten);
    }

    @Override
    public Statement visit(Statement.Assignment statement) {
        if (statement.value() instanceof Expression.IfThenElse(
                Expression condition, Expression thenValue, Expression elseValue)) {
            Statement assignThenValue = this.visit(new Statement.Assignment(statement.target(), thenValue));
            Statement assignElseValue = this.visit(new Statement.Assignment(statement.target(), elseValue));
            return new Statement.If(condition, List.of(assignThenValue), List.of(assignElseValue), false);
        }
        return statement;
    }
}
```

<div class="my-8 max-w-3xl mx-auto font-sans">
  <div class="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-3 items-stretch">
    <div class="p-4 rounded-2xl border border-indigo-200/80 bg-white shadow-xs flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-3">
          <span class="text-xs font-mono font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">Before Rewriting</span>
          <span class="text-[11px] font-mono text-zinc-500">Parser AST</span>
        </div>
        <div class="rounded-xl bg-zinc-900 text-zinc-100 p-3.5 font-mono text-xs leading-relaxed space-y-1.5">
          <div class="text-sky-300 font-semibold">Statement.Assignment</div>
          <div class="pl-3 border-l border-zinc-700 space-y-1">
            <div><span class="text-zinc-400">target:</span> <span class="text-amber-300">DISCOUNT</span></div>
            <div><span class="text-zinc-400">value:</span> <span class="text-purple-300 font-semibold">Expression.IfThenElse</span></div>
            <div class="pl-3 border-l border-purple-500/40 space-y-0.5 text-[11px]">
              <div><span class="text-zinc-400">condition:</span> CUSTOMER.TYPE = "VIP"</div>
              <div><span class="text-zinc-400">thenValue:</span> <span class="text-emerald-300">0.20</span></div>
              <div><span class="text-zinc-400">elseValue:</span> <span class="text-rose-300">0.05</span></div>
            </div>
          </div>
        </div>
      </div>
      <div class="mt-2.5 text-xs text-indigo-800 bg-indigo-50/70 border border-indigo-100 rounded-lg px-2.5 py-1.5">
        Branching lives inside an expression node
      </div>
    </div>
    <div class="flex items-center justify-center py-1 md:px-1">
      <div class="flex md:flex-col items-center gap-1 text-zinc-400">
        <span class="hidden md:inline text-[10px] font-mono uppercase tracking-wider text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">Rewrite</span>
        <svg class="w-5 h-5 rotate-90 md:rotate-0 text-emerald-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
      </div>
    </div>
    <div class="p-4 rounded-2xl border border-emerald-200/80 bg-white shadow-xs flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-3">
          <span class="text-xs font-mono font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">After Rewriting</span>
          <span class="text-[11px] font-mono text-zinc-500">SEMA AST</span>
        </div>
        <div class="rounded-xl bg-zinc-900 text-zinc-100 p-3.5 font-mono text-xs leading-relaxed space-y-1.5">
          <div class="text-emerald-300 font-semibold">Statement.If</div>
          <div class="pl-3 border-l border-zinc-700 space-y-1">
            <div><span class="text-zinc-400">condition:</span> CUSTOMER.TYPE = "VIP"</div>
            <div><span class="text-zinc-400">thenBody:</span></div>
            <div class="pl-3 border-l border-emerald-500/40 text-[11px]">
              <span class="text-sky-300">Assignment</span>(<span class="text-amber-300">DISCOUNT</span>, <span class="text-emerald-300">0.20</span>)
            </div>
            <div><span class="text-zinc-400">elseBody:</span></div>
            <div class="pl-3 border-l border-rose-500/40 text-[11px]">
              <span class="text-sky-300">Assignment</span>(<span class="text-amber-300">DISCOUNT</span>, <span class="text-rose-300">0.05</span>)
            </div>
          </div>
        </div>
      </div>
      <div class="mt-2.5 text-xs text-emerald-800 bg-emerald-50/70 border border-emerald-100 rounded-lg px-2.5 py-1.5">
        Standard <code class="font-mono text-[11px]">If</code> + <code class="font-mono text-[11px]">Assignment</code> for all later passes
      </div>
    </div>
  </div>
</div>

Look at how this focused rewriter puts every design principle from above into practice:
1. **Zero Boilerplate Traversal:** Implementing `RecursiveStatementRewriteVisitor` automatically rewrites `IF` expressions nested inside loops, `IF` blocks, `BEGIN CASE` branches, and label bodies.
2. **Contained Pattern Matching:** Pattern matching (`instanceof Expression.IfThenElse(...)`) stays isolated inside this single `visit(Statement.Assignment)` method.
3. **Handles Nested `IF` Expressions in One Pass:** Notice `this.visit(new Statement.Assignment(statement.target(), thenValue))` and `this.visit(new Statement.Assignment(statement.target(), elseValue))`. Calling `this.visit(...)` recursively on each branch turns chained expressions like `IF A THEN ... ELSE IF B THEN ... ELSE ...` into nested `Statement.If` nodes in one pass.
4. **Strict Pass Ordering:** `IfExpressionToStatementRewriter` runs right after `InputTrapCheckRewriter` (so even trap-handler assignments copied by an earlier pass get expanded) and before every `DIM`, `EQUATE`, `COMMON`, type, and Fact Promotion pass. And `ExpressionTransformer` enforces this invariant loudly: if an unsupported `Expression.IfThenElse` (for example, `X = 1 + IF ...`) ever reaches Stage 5, it throws `IllegalStateException` immediately instead of silently emitting broken code.

With SEMA's Source AST normalized into uniform statements and types, the Transformer converts those nodes into Java AST records, where the second half of our rewrite engine takes over.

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

Doing this in Fact Promotion instead of during the initial translation gives us four practical wins:
* **Clean Separation:** The parser and statement transformers focus on translating individual UniBasic operations into Java statements. They do not need to track method signatures or parameter lists.
* **One Place for Every Write Operation:** UniBasic mutates variables via direct assignments, `IF` expressions rewritten earlier by `IfExpressionToStatementRewriter`, database `READ`s, file `OPEN`s, terminal `INPUT`s, and `REMOVE`s. Because all of them become standard `Statement.Assignment` nodes first, `ParameterAssignmentRewriter` catches every write in one visitor method.
* **Exact Pass Ordering:** In `FactPromoter`, `ParameterAssignmentRewriter` runs strictly before `BlockAssignmentHoistRewriter` (so a subroutine parameter is never flagged for a local `var` declaration) and before `FieldCollector` (so if the parameter is later promoted to a class field for a `GOSUB` label, `FieldReferenceRewriter` turns `param.set(...)` into `this.param.set(...)` automatically).
* **Clear Mental Models:** SEMA handles UniBasic semantics, while Fact Promotion enforces JVM rules. Turning variable reassignment into `.set(...)` is strictly a Java requirement, so Fact Promotion is where it belongs.

---

## Summary of the Multi-Pass Pipeline

Splitting the transpiler into two separate rewrite pipelines on immutable trees gave us four key wins:
* **Clean Domain Separation:** SEMA fixes source semantics without knowing Java; Fact Promotion enforces Java and JVM rules without knowing UniBasic.
* **Easy Testing:** Every pass is a pure, isolated step mapping an immutable AST to a new immutable AST.
* **Compile-Time Safety with Sealed Records:** Sealed interfaces and immutable AST records let us add new statement variants and rewrite passes cleanly, with `javac` pointing to every affected visitor or transformer.
* **Dumb Emitters:** Because SEMA and Fact Promotion resolve equates, types, parameter mutations, and field promotion ahead of time, the emitter stays completely dumb and acts as a simple syntax printer.

---

## What Comes Next?

While statement rewriting and scope hoisting handle regular procedural code, legacy files hide a much tougher control-flow headache: **raw `GOTO`s**.

In the next article, **[Inside a Transpiler (Part 3): Handling the Unhandleable: Eliminating GOTOs](/en/blog/inside_a_transpiler_eliminating_gotos/)**, we dive into the 14-pass `GotoAnalyser` that turns arbitrary label jumps into structured loops, `continue`s, `break`s, and small state machines without touching bytecode.
