---
author: "Sarthak Makhija"
title: "Inside a Transpiler (Part 7): Transpiling at Enterprise Scale"
description: "Solving 64 KB JVM bytecode limits (Code too large), ghost calls, cryptic naming, Gradle module packaging, and heap pressure across 14,000 legacy files."
pubDate: 2026-11-28
weight: 7
tags: ["Compiler", "Transpiler", "Java", "JVM", "Bytecode", "Legacy code", "Architecture", "Legacy Modernization"]
draft: false
comingSoon: false
caption: "Inside a Transpiler (Part 7): Transpiling at Enterprise Scale"
---

Toy transpiler demos make migration look simple. In a demo, you assume clean input files, a formal grammar, complete dependency graphs, and a target runtime ready for generated code.

When migrating a thirty-year-old enterprise codebase with **more than 14,000 UniBasic files**, real-world scale breaks every single one of those assumptions.

Some of these problems showed up on day one while scanning the repository; others only surfaced once transpilation succeeded and `javac` or Gradle tried to compile the generated codebase. Before looking at how our architecture solved them, let's examine the six hardest hurdles we hit along the way.

<div class="not-prose my-6 rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs font-sans text-zinc-600 leading-relaxed">
  <strong class="text-zinc-900">Previously in Inside a Transpiler (Part 7 of 7):</strong> Beginning from the 7-stage pipeline in <a href="/en/blog/inside_a_transpiler_architecture/" class="underline text-zinc-800 hover:text-black">Part 1: Architecture</a> through <a href="/en/blog/inside_a_transpiler_eliminating_gotos/" class="underline text-zinc-800 hover:text-black">Part 3 (<code class="font-mono text-zinc-800">GOTO</code> elimination)</a> and <a href="/en/blog/inside_a_transpiler_parser_tracing/" class="underline text-zinc-800 hover:text-black">Part 6 (Parser Tracing)</a>, we now reach the final installment, where clean compiler design collides with real-world messes across 14,000+ legacy files (<a href="/en/blog/inside_a_transpiler_introduction/#the-series-roadmap" class="underline text-zinc-800 hover:text-black">Series Roadmap</a>).
</div>

---

## Part I: The Enterprise Hurdles

Enterprise codebases built over decades do not look like textbook examples. They carry OS quirks, dead code, and years of quick fixes.

## Hurdle 1: The Extensionless Filesystem and Unwanted Files

Modern repositories use file extensions (`.java`, `.ts`) to tell source code apart from config and docs. In MultiValue systems like Rocket UniData and UniVerse, **files have no extensions at all**.

A file named `PROCESS.PAYMENT` is a critical business program, and so is `PROCESS.ITEM`. Meanwhile, `__NOMAKE__` is an internal build flag, and `DOC` is a folder of release notes.

This created an immediate build problem:
* Certain files **had to be excluded** from transpilation because they were never meant to be compiled.
* Because files have no extension, non-code files like `__NOMAKE__` could not be filtered out by extension. When passed to the transpiler, the lexer choked on non-UniBasic tokens and aborted the build.
* At the same time, `$INCLUDE` fragments look identical to standalone programs. A file is an include fragment only because another file references it, not because of anything in its own syntax.

If the transpiler walked the directory tree blindly, it crashed on build flags or tried to compile include fragments as standalone classes.

## Hurdle 2: Ghost Calls and Compilation Errors in Generated Code

In a clean codebase, if program `A` calls program `B`, program `B` exists. In a thirty-year-old system touched by dozens of teams, the call graph has holes.

Years of partial cleanups left behind calls to files deleted in 1998, retired batch routines, or third-party libraries:

```basic
SUBROUTINE PROCESS.ORDER(ORDER.ID, STATUS)
    CALL VALIDATE.CUSTOMER(ORDER.ID, CUST.STATUS)
    CALL OBSOLETE.SYNC(ORDER.ID)
    CALL LOG.TRANSACTION(ORDER.ID)
RETURN
```

When scanning the repository, `OBSOLETE.SYNC` simply does not exist on disk.

This left us with two bad options:
* If the semantic analyzer treated missing targets as a fatal error, transpilation stopped across thousands of programs.
* If the transpiler emitted `ObsoleteSync.newInstance().obsoleteSync(orderId);`, **the generated Java code failed to compile** because `ObsoleteSync` did not exist.

## Hurdle 3: Short 1980s Names and Lost Business Context

Operating systems in the 1980s enforced 8-character filename limits, and developers wrote short uppercase abbreviations. Core subroutines had names like `ORD.DISC`, with parameters named `ORD.NO`, `P1`, and `STS.CD`.

Look at what happens when a transpiler translates those names as-is:

```java
// Mechanical Translation: Compiles, but unreadable
package com.generated;

public class OrdDisc {
    public static OrdDisc newInstance() {
        return new OrdDisc();
    }

    public void ordDisc(UnibasicValue ordNo, UnibasicValue p1, UnibasicValue stsCd) {
        if (ordNo.equalTo(UnibasicValue.from("TEST")).isTruthy()) {
            p1.set(UnibasicValue.from("OK"));
        }
    }
}
```

This code compiles, but it is hard for a human to read:
* Engineers debugging production issues cannot tell what `ordNo`, `p1`, or `stsCd` mean.
* Business domain meaning stays hidden behind old abbreviations.
* Call sites across the codebase keep unclear parameter orders, inviting subtle bugs.

## Hurdle 4: The 8,000+ Line Monolith Without Labels

In UniBasic, subroutines often contained internal label blocks invoked via `GOSUB LABEL`. In our transpiler architecture, each internal label block naturally transformed into its own Java `private` method:

```basic
SUBROUTINE CALCULATE.TAX(AMOUNT)
    GOSUB APPLY.SURCHARGE
    RETURN

APPLY.SURCHARGE:
    AMOUNT = AMOUNT * 1.05
    RETURN
```

In the generated Java class, `APPLY.SURCHARGE` becomes `private void applySurcharge()`. Because labels become separate private methods, programs with labels naturally split into smaller Java methods.

Across all 14,000 files, however, we found **seven huge routines over 8,000 lines long with no labels at all**. Over the years, developers kept appending business logic, calculations, and deeply nested `IF` blocks without ever adding a `GOSUB` label.

When converted to Java, **all 8,000+ lines landed inside one Java method**.

That hit a hard JVM limit:
* The Java Virtual Machine Specification caps a method's `code` array at **65,535 bytes** (64 KB).
* Because the 8,000-line routine had no labels to split into private methods, its single Java method produced over 100 KB of bytecode.
* The Java compiler (`javac`) stopped with a fatal compile error: `Error: Code too large`.

## Hurdle 5: The Flat Monolithic Package and Tangled Module Boundaries

Legacy UniBasic codebases are mostly flat: thousands of subroutines sit together in one shared folder without explicit namespaces.

A simple transpiler writes every generated file into one flat package (`package com.generated;`) inside one project. At more than 14,000 files, that breaks day-to-day engineering:

* **Slow incremental builds:** In one Gradle module with 14,000 Java classes, editing a widely used file forces a huge rebuild. Build times jump from seconds to minutes.
* **No team ownership:** Enterprise teams divide code by domain (`orders`, `customer`, `inventory`, `shipping`). One flat package gives them no isolation or ownership boundaries.
* **Hidden dependency cycles:** Without module boundaries enforcing layers, programs call freely across domains. That creates tangled cross-dependencies that block isolated testing, independent deploys, and modular refactoring.

## Hurdle 6: Holding 14,000 Immutable ASTs in Heap Memory

We cannot stream programs through the transpiler one file at a time: **all 14,000+ programs must be parsed and collected in memory before SEMA can run**, primarily because of **type propagation** (along with cross-program passes like arity alignment).

For example, consider one subroutine calling another that takes a `MAT` array parameter:

```basic
SUBROUTINE CALCULATE.RATES(MAT RATES)
    ...
RETURN

SUBROUTINE PROCESS.BATCH(ITEMS)
    CALL CALCULATE.RATES(ITEMS)
RETURN
```

Looking at `PROCESS.BATCH` in isolation, nothing reveals the type of `ITEMS`. Only because `CALCULATE.RATES` expects `MAT RATES` at that parameter position does SEMA know that `ITEMS` at the call site must be an array (`UnibasicValue[]`). Resolving types across calls requires iterating over all 14,000+ ASTs together across the whole call graph.

Because every AST node in our transpiler is an immutable Java record, running 34 SEMA passes across the entire repository creates two kinds of memory pressure:
* **Repeated AST rebuilds:** Passes construct new statement lists as they transform programs.
* **Duplicated long-lived data:** For example, if a shared `$INCLUDE` file like `INCLUDE/COMMON.CONSTANTS` defines 100 `EQUATE` constants (`EQUATE TRUE TO 1`, `EQUATE STATUS.ACTIVE TO "A"`) and 5,000 programs include it, parsing creates **500,000 separate copies** of those identical `Statement.Equate` records. Meanwhile, millions of repeated identifier names and literal strings (such as `"STATUS.ACTIVE"`, `"ORDER.ID"`, and `"Y"`) alongside already-parsed raw source text remain pinned in tenured heap.

Without active memory management, whole-repository SEMA runs easily pushed past 2 GB of heap and risked `OutOfMemoryError`.

---

## Part II: The Architectural Solutions

When hitting these messy realities, fragile transpilers pile on ad-hoc flags, regex hacks, or special cases inside the core parser.

Our migration proved a cleaner principle:

> No design can predict thirty years of legacy edge cases upfront. The value of a multi-pass transpiler is that each unexpected problem gets solved by an isolated pass, a targeted rule, or a local config change with zero impact on the rest of the pipeline.

Because our pipeline kept strict stage boundaries, separate Source and Target ASTs, and composable micro-rewriters, we never had to hack our core parser or distort UniBasic behavior.

Instead, each hurdle was handled by an isolated pass, rule, or config at the right stage of the pipeline.

## Solution 1: Exclusion Governance with `ExclusionSet`

To handle the reality that files had no extensions and non-code files like `__NOMAKE__` could not be transpiled, we introduced policy-driven governance into **Stage 1 (Source Discovery)**.

### External Exclusion Declarations

Rather than hardcoding file filters in Java, exclusions are defined in `exclusions.json`:

```json
{
  "exclusions": [
    {
      "path": "**/__NOMAKE__",
      "reason": "Internal UniData build marker file that cannot be transpiled"
    },
    {
      "path": "INCLUDE/TEMP.SESSION.INCLUDE",
      "reason": "Orphaned include fragment not referenced by any program"
    },
    {
      "path": "DOCS/**",
      "reason": "Documentation directory"
    }
  ]
}
```

In `ExclusionSet`, each glob pattern compiles into a `PathMatcher`:

```java
// Note: Code trimmed for brevity
public record Exclusion(String path, String reason) { }

public Optional<String> reasonFor(Path relativePath) {
    for (Matcher matcher : matchers) {
        // Each glob from exclusions.json is precompiled into a NIO PathMatcher
        if (matcher.pathMatcher().matches(relativePath)) {
            return Optional.of(matcher.reason());
        }
    }
    return Optional.empty();
}
```

### How SourceDiscovery Enforces Exclusions Before Tokenization

```java
// Note: Code trimmed for brevity
private Set<Path> walk(Path root) {
    Path absoluteRoot = root.toAbsolutePath().normalize();
    try (var paths = this.walker.walk(root)) {
        return paths
                .filter(Files::isRegularFile)
                .filter(path -> !path.getFileName().toString().startsWith(".")) // Skip .DS_Store, etc.
                .map(path -> path.toAbsolutePath().normalize())
                // Checked by filename/path alone: excluded files are never opened or lexed
                .filter(path -> !this.isExcluded(absoluteRoot.relativize(path)))
                .collect(Collectors.toUnmodifiableSet());
    } catch (IOException e) {
        throw new UncheckedIOException(e);
    }
}
```

When `isExcluded()` matches, it logs `WARNING: excluded <path>: <reason>` into an **Automated Migration Audit Report**, so skipped files never vanish silently.

---

## Solution 2: Dropped Call Transformation with `MissingProgramCallRewriter`

To solve Hurdle 2 (calls to deleted files breaking Java compilation), we added a multi-stage pass across **Semantic Analysis (SEMA)**, **The Transformer**, and **The Emitter**.

### Two Paths for Missing Programs

Because the target file does not exist on disk, calling `CALL OBSOLETE.SYNC` in the old system would have failed at runtime. When generating Java code, we had two choices:

1. **Option 1: Throw a runtime exception** at the call site (`throw new UnibasicProgramNotFoundException(...)`).
2. **Option 2: Drop the call with an in-place comment** recording the skipped call and reason.

Because these obsolete calls were verified dead code that should not crash batch jobs, the domain team chose **Option 2**. Our pipeline implemented it across three stages without hacking the parser:

1. **External catalog (`missing-programs.json`):** Declares missing targets and business reasons (`MissingProgramSet`):
   ```json
   {
     "missingPrograms": [
       {
         "name": "OBSOLETE.SYNC",
         "reason": "Decommissioned synchronization routine; replaced by SYNC.SERVICE.V2"
       }
     ]
   }
   ```

2. **SEMA (`MissingProgramCallRewriter`):** Replaces matching calls with a typed `Statement.DroppedCall`:

   ```java
   // Note: Code trimmed for brevity
   @Override
   public Statement visit(Statement.Call statement) {
       // Tag missing calls in Source AST without breaking call-arity or type passes
       return this.missingProgramSet
               .reasonFor(statement.programName())
               .<Statement>map(reason -> new Statement.DroppedCall(statement.programName(), reason))
               .orElse(statement);
   }
   ```

3. **Transformer (`DroppedCallTransformer`):** Converts `DroppedCall` to a Java comment node:

   ```java
   // Note: Code trimmed for brevity
   @Override
   public Statement transform(com.unibasictojava.transpiler.source.ast.Statement statement) {
       Statement.DroppedCall droppedCall = (Statement.DroppedCall) statement;
       // Converted in Target AST; the Emitter simply prints the comment as-is
       return new Statement.Comment(
           "CALL " + droppedCall.programName() + " dropped: " + droppedCall.reason()
       );
   }
   ```

4. **Emitted Java output:**

   ```java
   public void processOrder(UnibasicValue orderId, UnibasicValue status) {
       ValidateCustomer.newInstance().validateCustomer(orderId, custStatus);
       // CALL OBSOLETE.SYNC dropped: Decommissioned synchronization routine; replaced by SYNC.SERVICE.V2
       LogTransaction.newInstance().logTransaction(orderId);
   }
   ```

---

## Solution 3: Restoring Domain Semantics with `DomainRegistry`

To solve Hurdle 3 (short 1980s abbreviations producing unreadable Java), the transpiler reads an optional `domain-registry.json`:

```json
{
  "basePackage": "com.example.enterprise",
  "files": [
    {
      "fileName": "ORD.DISC",
      "package": "orders.pricing",
      "module": "pricing",
      "className": "OrderDiscountCalculator",
      "methodName": "calculateDiscount",
      "parameterMapping": {
        "ORD.NO": "orderNumber",
        "P1": "discountAmount",
        "STS.CD": "statusCode"
      }
    }
  ]
}
```

### Synchronizing Signatures, Usages, and Call Sites

During **Stage 5 (Transformation)**, `DomainRegistry` is passed to the transformers alongside their shared `TransformerRule` pipeline (such as `VariableNameTransformerRule`), keeping signatures, body references, and call sites in sync across three places:

#### 1. Class and Method Declarations (`SubroutineTransformer`)

`SubroutineTransformer` looks up the file in `DomainRegistry` to emit the registered package, class name, and public entry method:

```java
// Note: Code trimmed for brevity
ResolvedTarget resolvedTarget = ResolvedTarget.from(session.currentFileName(), domainRegistry);

return Statement.Class.withoutFields(
    resolvedTarget.packageName(), // com.example.enterprise.orders.pricing
    resolvedTarget.className(),   // OrderDiscountCalculator (and mapped to Gradle module "pricing")
    methods                       // public void calculateDiscount(...)
);
```

#### 2. Parameter Definitions and Body References (`VariableNameTransformerRule`)

Renaming parameters in a signature only works if every reference inside the body is renamed too. `VariableNameTransformerRule` rewrites each variable identifier across the AST: it applies explicit `parameterMapping` entries for the current file first (such as mapping `P1` to `discountAmount`), falls back to mechanical camelCase for unmapped names (converting `TOTAL.COUNT` to `totalCount`), and leaves built-in function names such as `LEN` untouched so mapped parameters never shadow them:

```java
// Note: Code trimmed for brevity
@Override
public Expression visit(Expression.Identifier expression) {
    String javaName = domainRegistryStrategy.nameFor(currentFileName, expression.name())
            .orElseGet(() -> mechanicalCaseStrategy.nameFor(expression.name()));

    return new Expression.Identifier(javaName, expression.type());
}
```

#### 3. Cross-Module Call Sites (`CallTransformer`)

When another program executes `CALL ORD.DISC(MY.ORDER, DISCOUNT, STATUS)`, `CallTransformer` resolves the target class and method from `DomainRegistry`, applies the calling program's naming rules to the arguments, and emits a factory-based method call (along with a cross-package `import` when needed):

```java
// Generated Java (trimmed for brevity)
package com.example.enterprise.orders.pricing;

public class OrderDiscountCalculator {

    public static OrderDiscountCalculator newInstance() {
        return new OrderDiscountCalculator();
    }

    public void calculateDiscount(
            UnibasicValue orderNumber,
            UnibasicValue discountAmount,
            UnibasicValue statusCode) {

        if (orderNumber.equalTo(UnibasicValue.from("TEST")).isTruthy()) {
            discountAmount.set(UnibasicValue.from("OK"));
        }
    }
}
```

```java
// Call site emitted by CallTransformer using DomainRegistry for ORD.DISC:
OrderDiscountCalculator.newInstance().calculateDiscount(myOrder, discount, status);
```

---

## Solution 4: Targeted Fact Promotion with `LongClassSplitter`

To solve Hurdle 4 (routines without labels hitting the JVM 64 KB method limit), we added structural AST splitting during **Fact Promotion (Stage 6)**.

Across all 14,000+ files, we found **exactly seven files** with this pattern: routines over 8,000 lines long with no subroutine labels.

When an edge case affects only seven files out of 14,000, writing global AST-splitting heuristics for the whole codebase is a bad trade. It could break the other 13,993 programs. Instead, we use explicit config: an external list called `LongProgramSet` paired with a Fact Promotion pass (`LongClassSplitter`) that runs **only on those seven programs**.

### External Governance with `LongProgramSet`

Rather than guessing how to partition code automatically, the seven outlier files and their structural partitions are declared in `long-programs.json`:

```json
{
  "longPrograms": [
    {
      "name": "ORDER.FULFILLMENT",
      "topLevelParts": 4,
      "reason": "8,200 line monolithic routine without labels"
    }
  ]
}
```

The configuration is straightforward: `topLevelParts` explicitly defines how many sequential slices to divide the top-level AST statements into (for example, partitioning an 8,200-line routine into four parts of approximately 2,000 lines each).

### A Selective Pass in Fact Promotion

In our pipeline, `LongClassSplitter` runs during **Fact Promotion (Stage 6)**. 

When `FactPromoter` processes a class, `LongClassSplitter` consults `LongProgramSet`:
* If the program is **not** present in `LongProgramSet`, `LongClassSplitter` returns the class completely untouched. For 13,993 programs, it is an absolute no-op, preserving zero overhead and zero risk of AST mutation.
* Only when a program matches an entry in `LongProgramSet` does `LongClassSplitter` activate to reshape the class.

### Why This Must Be Solved in the Target AST

In UniBasic, an 8,000-line subroutine with no labels is completely valid. The 65,535-byte limit (`Code too large`) is strictly a **JVM constraint**, so splitting belongs in the **Target AST (`target.ast`) during Fact Promotion (Stage 6)** rather than leaking Java bytecode rules into the UniBasic Source AST.

### How the Structural Transformation is Achieved

The mechanism is direct: split the Target AST method's top-level statements into `N` slices (`topLevelParts`) and chain each slice to the next.

<div class="my-6 rounded-2xl border border-zinc-200/80 bg-zinc-50/50 p-4 sm:p-5 font-sans shadow-xs">
  <div class="grid grid-cols-1 lg:grid-cols-11 gap-4 items-stretch">
    <div class="lg:col-span-5 p-4 rounded-xl border border-rose-200 bg-white flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-2.5">
          <span class="text-[11px] font-mono font-bold uppercase tracking-wider text-rose-600">Before</span>
          <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">&gt; 64 KB Limit</span>
        </div>
        <div class="p-3 bg-rose-50/60 rounded-lg border border-rose-100 font-mono text-xs">
          <div class="font-bold text-zinc-800">orderFulfillment(...)</div>
          <div class="text-zinc-500 mt-1">8,200 statements (~92 KB bytecode)</div>
        </div>
      </div>
      <div class="mt-3 p-2 rounded-lg bg-rose-100/70 border border-rose-200/80 text-xs font-medium text-rose-900 font-mono">Compilation Error: Code too large</div>
    </div>
    <div class="hidden lg:flex lg:col-span-1 items-center justify-center text-emerald-600 font-bold text-lg">&rarr;</div>
    <div class="lg:col-span-5 p-4 rounded-xl border border-emerald-200 bg-white flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between mb-2.5">
          <span class="text-[11px] font-mono font-bold uppercase tracking-wider text-emerald-600">After (4 Parts)</span>
          <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">&lt; 23 KB Each</span>
        </div>
        <div class="text-[11px] font-mono text-emerald-900 bg-emerald-50/70 border border-emerald-100 rounded px-2.5 py-1.5 mb-2">
          Shared fields via <strong>FieldCollector</strong>: <code>orderTotal</code>, <code>recordCount</code>
        </div>
        <div class="space-y-1 text-xs font-mono text-zinc-800 bg-zinc-50 border border-zinc-200/80 rounded-lg p-2.5">
          <div><strong>orderFulfillment()</strong> (1–2,050) &rarr; <code>Part1()</code></div>
          <div><strong>private Part1()</strong> (2,051–4,100) &rarr; <code>Part2()</code></div>
          <div><strong>private Part2()</strong> (4,101–6,150) &rarr; <code>Part3()</code></div>
          <div><strong>private Part3()</strong> (6,151–8,200) &rarr; <span class="text-emerald-700">returns</span></div>
        </div>
      </div>
    </div>
  </div>
</div>

Slicing statements by count might sound risky at first glance: what if statement 2,050 falls inside an `IF` condition or loop body? Because **each element in the Target AST `List<Statement>` is an entire self-contained statement node** (including an entire `IF ... ELSE` block, `FOR` loop, or `WHILE` loop), slicing the list never cuts a control-flow block in half.

`LongClassSplitter` coordinates this in three steps:
1. **Partitioning:** Slices `List<Statement>` into `topLevelParts` sublists.
2. **Sequential Chaining:** The entry method keeps the first slice and ends with `this.orderFulfillmentPart1()`, chaining through each private part so external call sites do not change.
3. **Preserving State (`FieldCollector`):** Variables shared across slices are promoted to private class fields rather than passed through long argument lists:

```java
// Generated Java (trimmed for brevity)
public class OrderFulfillment {

    // Promoted by FieldCollector: shared across sliced methods instead of long parameter lists
    private UnibasicValue orderTotal;
    private UnibasicValue recordCount;

    public void orderFulfillment(UnibasicValue customerId) {
        this.orderTotal = UnibasicValue.from(0);
        // Statements 1 to 2,050 execute here...
        this.orderFulfillmentPart1(); // Chain cleanly into Part 1 (< 23 KB bytecode)
    }

    private void orderFulfillmentPart1() {
        // Statements 2,051 to 4,100 read/write instance fields directly
        this.orderTotal = this.orderTotal.add(UnibasicValue.from(100));
        this.orderFulfillmentPart2();
    }
}
```

State flows cleanly through instance fields, every method stays well below 64 KB, and all seven label-free programs compile cleanly into Java.

---

## Solution 5: Gradle Multi-Module Packaging and Dependency Discovery

To solve Hurdle 5, we split responsibilities across two separate projects: **`transpiler`** emits source files into module directories, and the companion **`shell`** CLI handles builds and Gradle packaging.

### 1. What the Transpiler Does: Emitting Module Layouts

During **Stage 7 (Emission)**, the transpiler reads each file's `"module"` from `domain-registry.json` (defaulting to `app` when omitted) and uses `ModuleLayout` to write every class into its Gradle module path instead of one flat folder:

```java
// Note: Code trimmed for brevity
static Path packageDirectory(Path outputDirectory, String moduleName, String packageName) {
    // ("output", "pricing", "com.example.enterprise.orders.pricing")
    //   -> output/pricing/src/main/java/com/example/enterprise/orders/pricing
    return outputDirectory
            .resolve(moduleName)
            .resolve(Path.of("src", "main", "java"))
            .resolve(packageName.replace('.', '/'));
}
```

For `ORD.DISC` (mapped earlier to `"module": "pricing"`), the transpiler emits directly to:

```
output/pricing/src/main/java/com/example/enterprise/orders/pricing/OrderDiscountCalculator.java
```

### 2. What the Shell Does: `transpile`, `compile`, and `assemble`

The **`shell`** module exposes three CLI commands:
* **`transpile`:** Runs the 7-stage pipeline and writes Java classes into their `<module>/src/main/java/...` folders.
* **`compile`:** Generates runtime stubs, runs transpilation, and compiles all generated Java classes across modules to verify every symbol.
* **`assemble`:** Invokes `transpile` and turns the output into a buildable multi-module Gradle workspace.

### How the `assemble` Command Works

Once `transpile` populates the module directories, `assemble` turns the output into a working multi-module Gradle build in four steps:

1. **Run transpilation:** Writes all 14,000+ classes into `<module>/src/main/java/...` via `ModuleLayout`.
2. **Identify module dependencies:** Scans emitted `.java` files for `import` declarations and `.newInstance()` calls, mapping both calling and target file paths to their module folders (for example, `OrderCheckoutService` under `checkout/` calling `OrderDiscountCalculator` under `pricing/` adds `:pricing` to `checkout`).
3. **Fail fast on cycles:** Detects circular dependencies across modules (such as `pricing` calling `checkout` while `checkout` calls `pricing`) and aborts with a diagnostic report before writing Gradle files.
4. **Emit Gradle build descriptors:** Writes the root `settings.gradle` and a `build.gradle` inside each module:

```groovy
// checkout/build.gradle
plugins {
    id 'java-library'
}

dependencies {
    implementation project(':catalogue')         // Base module holding TranspiledClasses
    implementation project(':pricing')           // Discovered from OrderDiscountCalculator usage
    implementation project(':inventory')
    implementation project(':transpiler-runtime')
}
```

---

## Solution 6: Scaling Heap-Allocated Immutable ASTs Across 14,000 Files

Because type propagation requires collecting all 14,000+ parsed programs before SEMA can start, the transpiler must hold all those ASTs, per-program symbol tables, and call registries in RAM at the same time.

When heap demand pushed past 2 GB, our first instinct was to question two foundational AST design choices we made in [Part 2](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/): storing nodes as **heap-allocated Java records** instead of compact flat arrays, and keeping every tree **strictly immutable** instead of mutating nodes in place.

Before rewriting the core AST model, we evaluated both trade-offs and profiled what was actually occupying tenured heap.

### Why Heap-Allocated Nodes Instead of a Cache-Aligned AST?

In systems compilers (like C++, Rust, or Zig toolchains), engineers often use **Data-Oriented Design (DoD)**. Instead of allocating object graphs on the heap, those compilers pack AST nodes into flat memory arrays, arenas, or index pools to improve CPU cache locality and avoid pointer chasing.

When memory pressure showed up across 14,000 files, an obvious question was whether plain heap-allocated Java records were the wrong representation.

<div class="my-8 p-6 bg-gradient-to-br from-amber-50/60 via-white to-white border border-amber-200/80 rounded-2xl font-sans shadow-xs">
  <div class="flex items-center gap-3 mb-3">
    <div class="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center text-amber-700 font-bold text-sm">!</div>
    <span class="text-xs font-bold tracking-wider text-amber-900 uppercase">Avoiding Accidental Complexity</span>
  </div>
  <p class="text-[14.5px] text-zinc-700 leading-relaxed mb-0">
    Flat arena buffers add a lot of code complexity because every child reference becomes an integer offset in a pre-allocated pool. When you are already reverse-engineering an undocumented language across 14,000 production files, adding, lifting, or swapping subtrees across 50 rewrite passes with buffer offset math adds unnecessary mental overhead. <strong>Developer speed, flexible models, and compile-time type safety mattered far more than CPU cache layout.</strong> With ordinary heap records, our transpiler already processes all 14,000 files end-to-end in 75 to 80 seconds.
  </p>
</div>

### Why an Immutable AST? The Architecture of Tree Safety

A fundamental principle of our transpiler is that **every AST node is strictly immutable**.

Once a `Statement.If` or `Statement.Assignment` is created by a parser or a rewrite pass, its properties, conditions, and child statement lists can never be mutated. If a pass needs to modify an `IF` statement, it constructs a new `Statement.If` node with the updated fields.

Why take on the discipline of immutability in an AST that undergoes 50 transformation passes?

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

* **Preventing Tree Corruption and Traversal Bugs:** In a mutable AST, modifying a `List<Statement>` while looping over it with `for-each` throws `ConcurrentModificationException`, and removing index `2` in an index loop skips index `3`. Likewise, if a mutable pass crashes on line 201 of a 500-line program, statements 1 to 200 are left half-mutated. With immutable nodes, each pass produces a fresh output tree and leaves the input intact.
* **Deterministic Testing and Snapshotting:** Every pass behaves as a pure transformation (`UnibasicProgram rewritten = pass.visit(program);`). Unit tests construct an input AST, invoke a rewriter, and assert on the output, and snapshots before and after any pass let us diff exact changes at any stage.

### The Immutable Copy Trade-Off: Measure Before Optimizing

Because every AST node is strictly immutable, passes construct updated lists and nodes instead of mutating trees in place:

```java
```java
public interface RecursiveStatementRewriteVisitor extends StatementRewriteVisitor {

    default List<Statement> rewriteBody(List<Statement> body) {
        return body.stream().map(statementInBody -> statementInBody.accept(this)).toList();
    }

    @Override
    default Statement visit(Statement.If statement) {
        // Allocates a fresh Statement.If and body lists even when child statements did not change
        return new Statement.If(
                statement.condition(),
                rewriteBody(statement.thenBody()),
                rewriteBody(statement.elseBody()),
                statement.chainedElseIf()
        );
    }
}
```

Notice that `visit(Statement.If)` builds a new `Statement.If` node and new body lists even when nothing inside `thenBody` or `elseBody` changed in that pass.

We tested whether skipping allocation on unchanged blocks (checking identity and returning the original node) was worth adding across the visitors. Across SEMA's 34 passes on all 14,000 production files, **skipping unchanged rewrites saved only about 150 MB of heap memory across the whole run**. Adding identity checks and dirty flags to every visitor would have bloated the code for very little gain.

Real heap profiles told a different story: while generational GC cleans up short-lived rewrite copies quickly in the young generation, long-lived duplicated objects in tenured space were the real problem.

We fixed the actual heap hogs across three targeted changes without changing the immutable AST model:

### 1. AST Node Interning Across Files (`EquateInterner`)
In UniBasic, programs pull in `$INCLUDE` headers full of constants and aliases declared with `EQU` or `EQUATE`:

<div class="my-6 space-y-3 font-sans">
  <div class="p-4 rounded-xl border border-indigo-200/80 bg-gradient-to-br from-indigo-50/50 via-white to-white shadow-xs">
    <div class="flex items-center justify-between mb-2">
      <span class="text-xs font-mono font-bold uppercase tracking-wider text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded border border-indigo-200">Shared Header File</span>
      <span class="text-xs font-mono text-zinc-500 font-semibold">INCLUDE/COMMON.CONSTANTS</span>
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
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INCLUDE</span> <span class="text-emerald-300">COMMON.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines all 4 equates into Program A AST</div>
      </div>
    </div>
    <div class="p-4 rounded-xl border border-teal-200/80 bg-white shadow-xs">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs font-mono font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded border border-teal-100">Program B</span>
        <span class="text-xs font-mono text-zinc-500">PROGRAM.B</span>
      </div>
      <div class="bg-zinc-900 text-zinc-100 p-3 rounded-lg font-mono text-xs overflow-x-auto">
        <div><span class="text-amber-400 font-semibold">$INCLUDE</span> <span class="text-sky-300">INCLUDE</span> <span class="text-emerald-300">COMMON.CONSTANTS</span></div>
        <div class="text-zinc-500 text-[11px] mt-1">// Inlines identical 4 equates into Program B AST</div>
      </div>
    </div>
  </div>
</div>

Without interning, every single program that parses this shared include file allocates its own separate copies of those `Statement.Equate` nodes. When 5,000 programs inline a header defining 100 equates, parsing produces 500,000 individual `Statement.Equate` record instances.

Because our AST nodes are immutable, sharing instances across different program trees is completely safe. We added `EquateInterner` to deduplicate these nodes:

```java
```java
public final class EquateInterner {

    public static final EquateInterner INSTANCE = new EquateInterner();
    private final Map<Statement.Equate, Statement.Equate> equates = new HashMap<>();

    public Statement.Equate intern(Statement.Equate equate) {
        // Value-based equals/hashCode on Java records returns one canonical instance across all ASTs
        return equates.computeIfAbsent(equate, canonical -> canonical);
    }
}
```

Java records give us value-based `equals()` and `hashCode()` out of the box, so `equates.computeIfAbsent()` returns one shared canonical instance and lets duplicate copies be collected immediately. Across the repository, this collapsed millions of duplicate equate nodes into a small shared set.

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
        '-XX:+UseStringDeduplication'
    ]
}
```

With G1 garbage collection, `-XX:+UseStringDeduplication` scans in the background during GC pauses, spots separate `String` objects with identical characters, and points their internal `byte[]` arrays to a single shared copy.

### 3. Releasing Inlined Source Text as Files Are Parsed (`TranspileableSources`)
Because `SourceDiscovery` resolves `$INCLUDE` directives upfront, its output holds the expanded source text for all 14,000+ files at once.

If the parsing loop kept that entire map intact while building 14,000 ASTs, **all raw inlined source text and all 14,000 ASTs would stay in RAM at the same time**. Instead, `TranspileableSources` wraps that map in a one-shot `Iterator` whose `next()` deletes each entry as soon as it hands the file to the parser:

```java
public final class TranspileableSources implements Iterator<SourceFile> {

    // File path -> full inlined UniBasic source text not yet handed to the parser
    private final Map<Path, String> remaining;

    @Override
    public boolean hasNext() {
        return !remaining.isEmpty();
    }

    @Override
    public SourceFile next() {
        Iterator<Map.Entry<Path, String>> files = remaining.entrySet().iterator();
        Map.Entry<Path, String> next = files.next();
        files.remove(); // Drop from the backing map as soon as this file is handed to the parser
        return new SourceFile(next.getKey(), next.getValue());
    }
}
```

The pipeline consumes `TranspileableSources` one file at a time:

```java
// Note: Code trimmed for brevity
while (sources.hasNext()) {
    SourceFile sourceFile = sources.next(); // Removed from TranspileableSources.remaining
    UnibasicProgram program = parse(sourceFile);
    parsed.add(new UnibasicProgramFile(sourceFile.path(), program));
    // sourceFile leaves scope here, so GC can collect its inlined source text right away
}
```

As each file finishes parsing into an AST, nothing retains a reference to its inlined text, letting GC reclaim that memory incrementally before SEMA even begins.

With these three changes in place, full-repository transpilation across all 14,000+ files runs comfortably under a **2 GB max heap**, without giving up heap-allocated Java records or AST immutability.

---

## Summary: Handling Enterprise Scale

<div class="not-prose my-8 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-4 sm:p-5 font-sans shadow-xs space-y-2.5">
  <div class="flex items-center justify-between px-1 pb-1 text-[11px] font-mono font-bold uppercase tracking-wider text-zinc-500">
    <span>Pipeline Stage &amp; Enterprise Hurdle</span>
    <span class="hidden sm:inline">Architectural Mechanism</span>
  </div>
  <div class="rounded-xl border border-sky-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-sky-700 bg-sky-50 px-2 py-0.5 rounded border border-sky-200/70 mb-1.5">Stage 1 · Source Discovery</div>
      <div class="font-bold text-sm text-zinc-900">Extensionless Filesystems</div>
      <div class="text-xs text-zinc-500 mt-0.5">Non-code files like <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">__NOMAKE__</code> lack extensions and crash blind lexing.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-sky-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-sky-50/50 border border-sky-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-sky-900">ExclusionSet</code> glob matching + single-pass <code class="font-mono font-semibold text-sky-900">IncludeInliner</code>
    </div>
  </div>
  <div class="rounded-xl border border-purple-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-purple-700 bg-purple-50 px-2 py-0.5 rounded border border-purple-200/70 mb-1.5">Stages 4 &amp; 5 · SEMA &amp; Transformer</div>
      <div class="font-bold text-sm text-zinc-900">Broken Code Graphs</div>
      <div class="text-xs text-zinc-500 mt-0.5">Ghost calls to long-deleted programs break Java compilation downstream.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-purple-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-purple-50/50 border border-purple-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-purple-900">MissingProgramCallRewriter</code> + <code class="font-mono font-semibold text-purple-900">DroppedCallTransformer</code> to in-place comments
    </div>
  </div>
  <div class="rounded-xl border border-amber-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200/70 mb-1.5">Stage 5 · The Transformer</div>
      <div class="font-bold text-sm text-zinc-900">Short Legacy Naming</div>
      <div class="text-xs text-zinc-500 mt-0.5">1980s 8-character uppercase abbreviations produce unreadable Java names.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-amber-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-amber-50/50 border border-amber-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-amber-900">DomainRegistry</code> + recursive <code class="font-mono font-semibold text-amber-900">VariableNameTransformerRule</code>
    </div>
  </div>
  <div class="rounded-xl border border-emerald-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200/70 mb-1.5">Stage 6 · Fact Promotion</div>
      <div class="font-bold text-sm text-zinc-900">JVM (method) 64 KB Bytecode Limit</div>
      <div class="text-xs text-zinc-500 mt-0.5">Seven 8,000+ line routines without labels exceed the JVM method bytecode ceiling.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-emerald-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-emerald-50/50 border border-emerald-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-emerald-900">LongProgramSet</code> + Target AST <code class="font-mono font-semibold text-emerald-900">LongClassSplitter</code> + <code class="font-mono font-semibold text-emerald-900">FieldCollector</code>
    </div>
  </div>
  <div class="rounded-xl border border-indigo-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200/70 mb-1.5">Stage 7 &amp; Shell Tooling</div>
      <div class="font-bold text-sm text-zinc-900">Flat Monolithic Package</div>
      <div class="text-xs text-zinc-500 mt-0.5">Putting 14,000 files into one package breaks incremental builds and team ownership.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-indigo-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-indigo-50/50 border border-indigo-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-indigo-900">ModuleLayout</code> packaging + <code class="font-mono font-semibold text-indigo-900">shell</code> module with <code class="font-mono font-semibold text-indigo-900">assemble</code>
    </div>
  </div>
  <div class="rounded-xl border border-rose-200/80 bg-white p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
    <div class="md:col-span-5">
      <div class="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold uppercase tracking-wider text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200/70 mb-1.5">Stages 1, 2 &amp; 4 · Memory</div>
      <div class="font-bold text-sm text-zinc-900">Whole-Repo Heap Pressure</div>
      <div class="text-xs text-zinc-500 mt-0.5">14,000 immutable ASTs, duplicated includes, and strings push heap over 2 GB.</div>
    </div>
    <div class="hidden md:flex md:col-span-1 justify-center text-rose-400">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
    </div>
    <div class="md:col-span-6 rounded-lg bg-rose-50/50 border border-rose-100 px-3.5 py-2.5 text-xs text-zinc-700 leading-relaxed">
      <code class="font-mono font-semibold text-rose-900">EquateInterner</code> + <code class="font-mono font-semibold text-rose-900">TranspileableSources</code> + <code class="font-mono font-semibold text-rose-900">-XX:+UseStringDeduplication</code>
    </div>
  </div>
</div>

---

## Frequently Asked Questions

### 1. Was the generated Java code clean and idiomatic?

**Predictable and debuggable, yes; textbook OOP, no.** Transpiling 30 years of procedural code preserves exact runtime semantics first (including dynamic values, multi-value delimiters, and shared `COMMON` state) rather than forcing artificial object hierarchies.

Instead, the pipeline emits hooks for readability and gradual refactoring: `DomainRegistry` maps cryptic 8-character abbreviations into domain-named classes, packages, and parameters; `ModuleLayout` + `assemble` enforce domain subproject boundaries; and `MissingProgramCallRewriter` / `ExclusionSet` document skipped legacy paths inline. The output reflects its procedural roots, yet engineers can read, debug, and modernize it step by step in an IDE.

### 2. How were the transpiler and the generated codebase tested?

Testing ran at two levels:

* **Transpiler correctness:** Unit tests across lexing, Pratt parsing, SEMA rewriters, `TransformerRule`s, Fact Promotion, and emitter templates, paired with end-to-end fixture suites (`CallIntegrationTest`, `DimArrayIntegrationTest`, `GoSubIntegrationTest`, `CommonIntegrationTest`) and target runtime value-semantics checks.
* **Migrated system parity:** Since a 30-year-old codebase rarely ships with unit tests, once `compile` and `assemble` succeeded across all 14,000+ classes, real business flows were verified via **manual E2E testing**, **existing automated API test suites**, and side-by-side comparisons against the legacy UniBasic engine.

### 3. What types of issues were discovered, and how did you hunt for silent logical bugs?

Migration defects fell into three tiers, from easiest to hardest to catch:

1. **Transpilation failures (easy):** Lexer or parser errors from undocumented dialects or stray artifacts like `__NOMAKE__`, reported immediately with span-based parser traces.
2. **Java compilation errors (easy):** Programs that transpiled cleanly, then failed `javac`: missing subroutine targets, identifier collisions like `SLOT.1` and `SLOT1` both mapping to `slot1`, scoping mismatches, or 8,000-line monoliths hitting `Code too large`.
3. **Silent logical bugs (hardest):** Valid Java that compiles cleanly yet diverges subtly at runtime.

To hunt down silent bugs across 14,000 files before E2E testing, we cataloged concrete **semantic hazard areas** (such as arrays re-dimensioned in subroutines, positional `COMMON` bindings, values kept across calls, and statement clauses) and used **Claude** to scan candidates across the generated Java alongside the original UniBasic source.

For example, in UniBasic, re-executing `DIM ARR(n)` inside a `GOSUB` label preserves existing elements; naively emitting `this.arr = new UnibasicValue[n];` cleared the array on subsequent visits while compiling fine. Once flagged, we fixed the Transformer to emit `UnibasicArrayRuntime.createOrResizeOneDimensional` and `createOrResizeTwoDimensional` so existing elements survive resizes.

### 4. Does this architecture only apply to UniBasic to Java, or does it generalize to migrations like COBOL to Java?

The blueprint applies directly to **COBOL to Java**, RPG to Java, or PL/SQL to Java because the underlying structural problems are the same:

| Structural Challenge | UniBasic | COBOL |
| :--- | :--- | :--- |
| Textual inclusion before parsing | `$INCLUDE` / `INCLUDE` fragments | `COPY` books (`COPYBOOK`s) |
| Unstructured jumps &amp; fall-through | `GOTO`, `GOSUB`, label fall-through | `GO TO`, `PERFORM` paragraphs |
| Shared global &amp; by-reference state | `COMMON` blocks, subroutine args | `LINKAGE SECTION`, `USING BY REFERENCE` |
| Target JVM &amp; legacy naming limits | 8,000-line routines (`&gt; 64 KB`), 8-char names | Large batch programs, short legacy identifiers |

Because **Source AST** analysis (SEMA) is isolated from **Target AST** adaptation (Fact Promotion) and the output depends only on a decoupled runtime library, swapping the front end lets the same Target AST passes, multi-module `shell` packaging, and semantic hazard scans drive a **COBOL to Java** migration.

---

## By the Numbers

<div class="not-prose my-6 rounded-2xl border border-zinc-200 bg-zinc-50/70 p-5 sm:p-6 font-sans shadow-xs">
  <div class="text-xs font-mono font-bold uppercase tracking-wider text-zinc-500 mb-4">Enterprise Transpilation Snapshot</div>
  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-zinc-900">14,000+</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Legacy UniBasic Files</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">Extensionless repository parsed, analyzed, and packaged into Gradle modules.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-indigo-700">75–80s</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Full-Repository Transpilation Time</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">End-to-end immutable multi-pass run across the whole codebase.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-purple-700">50 Passes</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Multi-Pass AST Rewriting</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">34 SEMA Source AST passes (20 non-GOTO + 14 for <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">GOTO</code>s) + 16 Fact Promotion Target AST passes (at the time of writing this series).</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4">
      <div class="text-2xl font-mono font-bold text-emerald-700">~3,300 → 0</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">Raw <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">GOTO</code>s Eliminated</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">Across 130,000+ labels, rewritten before Stage 5 into structured Java control flow.</div>
    </div>
    <div class="rounded-xl border border-zinc-200/80 bg-white p-4 sm:col-span-2 lg:col-span-2">
      <div class="text-2xl font-mono font-bold text-amber-700">&gt; 64 KB → &lt; 23 KB</div>
      <div class="text-xs font-semibold text-zinc-800 mt-1">7 Label-Less Monoliths Partitioned (JVM Bytecode Limit)</div>
      <div class="text-xs text-zinc-500 mt-0.5 leading-relaxed">8,000+ line routines automatically sliced into chained methods so every generated class passes <code class="font-mono text-[11px] bg-zinc-100 px-1 rounded">javac</code>.</div>
    </div>
  </div>
</div>

---

## When *Not* to Build a Deterministic Transpiler

Before reaching the epilogue, one honest architectural caveat is worth stating: **you should not build a two-AST, 50-pass deterministic transpiler for every migration**. Building a full lexer, empirical grammar, target runtime, stub generator, and control-flow restructuring engine carries heavy upfront engineering cost. That investment paid off here because we faced over **14,000 legacy files**, no public formal grammar, and a hard requirement for reproducible, byte-identical output with strict runtime parity, where a pure LLM rewrite or ad-hoc regex script would drift silently across millions of lines. If you are migrating 150 well-isolated scripts, retiring functionality outright, or intentionally redesigning a product from scratch around new domain models, an AI-assisted rewrite backed by strong behavioral tests, or simply retiring the code, is usually far faster and cheaper than building a compiler.

---

## Series Epilogue

This concludes our seven-part journey into building an industrial-grade transpiler:

1. **[Transpiler Architecture](/en/blog/inside_a_transpiler_architecture/):** The seven-stage pipeline converting legacy MultiValue UniBasic to structured Java 17.
2. **[Multi-Pass AST Rewriting: SEMA and Fact Promotion](/en/blog/inside_a_transpiler_multi_pass_ast_rewriting_sema_and_fact_promotion/):** Traversing and reshaping syntax trees across language boundaries using immutable trees, SEMA, and Fact Promotion.
3. **[Handling the Unhandleable: Eliminating GOTOs](/en/blog/inside_a_transpiler_eliminating_gotos/):** Converting unstructured procedural jump patterns into structured loops, continues, labelled breaks, calls, and isolated state machines.
4. **[Foundations of an Industrial Transpiler](/en/blog/inside_a_transpiler_foundations/):** Engineering discipline, dumb emitters, and decoupled target runtimes.
5. **[The Target Runtime for Transpiled Code](/en/blog/inside_a_transpiler_target_runtime/):** Emulating dynamic string-number duality, pass-by-reference cells, and candidate decoupling.
6. **[Observability in Transpilers: Parser Tracing](/en/blog/inside_a_transpiler_parser_tracing/):** Turning parser debugging into a deterministic science with span-based tracing.
7. **[Transpiling at Enterprise Scale](/en/blog/inside_a_transpiler_enterprise_scale/):** Absorbing messy filesystems, ghost dependencies, JVM bytecode limits, and domain preservation across 14,000 files.

Modernizing millions of lines of legacy enterprise software with a transpiler is hard engineering work. When your pipeline keeps strict stage boundaries, treats syntax trees as immutable records, and isolates language rules, **every legacy problem has a clean fix**.
